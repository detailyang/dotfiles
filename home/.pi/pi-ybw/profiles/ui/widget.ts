/**
 * The `● Executors` widget above the editor, after pi-subagents' agent-widget:
 *
 * ```
 * ● Executors
 * ├─ ✓ Count LOC · 3 tool uses · 4.0s
 * ├─ ● Find TODOs · 5 tool uses · 12.3k token · 12.3s
 * │    ⎿  reading 2 files…
 * └─ ◦ 2 queued
 * ```
 *
 * It lists every executor (see WidgetMode). A finished
 * executor stays for the rest of the turn it finished in; a failed one for two
 * more turns.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, EXECUTOR_NAMES, statusIcon, stats, type AgentNames, type Paint } from "./format.ts";

/**
 * What the widget lists, as pi-subagents' `widgetMode`. `all` is the default:
 * the tool card draws nothing while an executor runs, so this tree is the one
 * live view of every executor, blocking or background.
 */
export type WidgetMode = "all" | "background" | "off";

const KEY = "pi-profile-agents";
const STATUS_KEY = "pi-profile-agents";
/** Body lines before the rest fold into `+N more`. */
const MAX_LINES = 12;
/**
 * Widget redraw period. It only advances the elapsed clock on live rows;
 * nothing animates, so a tenth of a second of lag is fine.
 */
const TICK_MS = 250;
const ERROR_LINGER_TURNS = 2;

type WidgetUI = Pick<ExtensionUIContext, "setWidget" | "setStatus">;

export function widgetLines(
  records: ExecutorRecord[], paint: Paint, width: number, now = Date.now(), names: AgentNames = EXECUTOR_NAMES,
): string[] {
  const running = records.filter((record) => record.phase === "running" || record.phase === "checking");
  const queued = records.filter((record) => record.phase === "queued");
  const finished = records.filter((record) => !isActive(record));
  if (running.length + queued.length + finished.length === 0) return [];
  const active = running.length + queued.length > 0;
  const color = active ? "accent" : "dim";
  const clip = (line: string) => truncateToWidth(line, width);
  const lines = [clip(`${paint.fg(color, active ? "●" : "○")} ${paint.fg(color, names.title)}`)];

  const items: string[][] = [];
  const dot = paint.fg("dim", "·");
  // pi-subagents' renderFinishedLine: a clean finish needs no word, the rest say why.
  for (const record of finished) {
    const status = record.phase === "stopped" ? paint.fg("dim", " stopped")
      : record.phase === "failed" ? paint.fg("error", ` ${record.outcome ?? "failed"}`) : "";
    items.push([`${statusIcon(record, paint)} ${paint.fg("dim", record.label)} ${dot} ${paint.fg("dim", stats(record, now))}${status}`]);
  }
  for (const record of running) {
    items.push([
      `${statusIcon(record, paint)} ${paint.bold(record.label)} ${dot} ${paint.fg("dim", stats(record, now))}`,
      paint.fg("dim", `  ⎿  ${activity(record)}`),
    ]);
  }
  if (queued.length > 0) items.push([`${paint.fg("muted", "◦")} ${paint.fg("dim", `${queued.length} queued`)}`]);

  // Running executors first when space runs out, then the queue, then finished ones.
  let budget = MAX_LINES;
  const keep = new Set<string[]>();
  for (const group of [items.filter((item) => item.length === 2), items.filter((item) => item.length === 1)]) {
    for (const item of group) {
      if (item.length > budget) continue;
      keep.add(item);
      budget -= item.length;
    }
  }
  const shown = items.filter((item) => keep.has(item));
  const hidden = items.length - shown.length;
  if (hidden > 0) shown.push([paint.fg("dim", `+${hidden} more`)]);
  shown.forEach((item, index) => {
    const last = index === shown.length - 1;
    lines.push(clip(`${paint.fg("dim", last ? "└─" : "├─")} ${item[0]}`));
    if (item[1]) lines.push(clip(`${paint.fg("dim", last ? "   " : "│  ")}${item[1]}`));
  });
  return lines;
}

export class ExecutorWidget {
  private ui: WidgetUI | undefined;
  private tui: TUI | undefined;
  private registered = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private status: string | undefined;
  /** Turns each finished executor has been visible for. */
  private readonly age = new Map<number, number>();
  private readonly registry: ExecutorRegistry;
  mode: WidgetMode;
  private readonly names: AgentNames;

  constructor(registry: ExecutorRegistry, mode: WidgetMode = "all", names: AgentNames = EXECUTOR_NAMES) {
    this.registry = registry;
    this.mode = mode;
    this.names = names;
    registry.subscribe(() => this.update());
  }

  attach(ui: WidgetUI): void {
    if (ui === this.ui) return;
    this.ui = ui;
    this.registered = false;
    this.status = undefined;
    this.update();
  }

  /** A coordinator turn started: age finished rows so they drop out. */
  onTurn(): void {
    for (const [id, turns] of this.age) this.age.set(id, turns + 1);
    this.update();
  }

  /** Executors the widget shows now, in display order. */
  visible(): ExecutorRecord[] {
    if (this.mode === "off") return [];
    return this.registry.list().filter((record) => {
      if (this.mode === "background" && !record.background) return false;
      if (isActive(record)) return true;
      if (!this.age.has(record.id)) this.age.set(record.id, 0);
      return this.age.get(record.id)! < (record.phase === "done" ? 1 : 1 + ERROR_LINGER_TURNS);
    });
  }

  update(): void {
    if (!this.ui) return;
    const records = this.visible();
    const running = records.filter((record) => record.phase === "running" || record.phase === "checking").length;
    const queued = records.filter((record) => record.phase === "queued").length;
    const status = running + queued > 0
      ? `${[running ? `${running} running` : "", queued ? `${queued} queued` : ""].filter(Boolean).join(", ")} ${this.names.noun}${running + queued === 1 ? "" : "s"}`
      : undefined;
    if (status !== this.status) {
      this.ui.setStatus(STATUS_KEY, status);
      this.status = status;
    }
    if (records.length === 0) {
      if (this.registered) this.ui.setWidget(KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      this.stopTimer();
      return;
    }
    if (running + queued > 0) this.startTimer();
    else this.stopTimer();
    if (this.registered) {
      this.tui?.requestRender();
      return;
    }
    this.registered = true;
    this.ui.setWidget(KEY, (tui, theme) => {
      this.tui = tui;
      return {
        render: () => widgetLines(this.visible(), theme as Paint, tui.terminal.columns, Date.now(), this.names),
        invalidate: () => { this.registered = false; this.tui = undefined; },
      };
    }, { placement: "aboveEditor" });
  }

  dispose(): void {
    this.stopTimer();
    if (this.registered) this.ui?.setWidget(KEY, undefined);
    if (this.status) this.ui?.setStatus(STATUS_KEY, undefined);
    this.registered = false;
    this.ui = undefined;
  }

  private startTimer(): void {
    if (this.timer) return;
    // Redraws only to move the elapsed clock; nothing here animates.
    this.timer = setInterval(() => this.tui?.requestRender(), TICK_MS);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
