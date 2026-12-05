/**
 * The `● Executors` widget above the editor, after pi-subagents' agent-widget:
 *
 * ```
 * ● Executors
 * ├─ ⠹ Find TODOs  #1 · ↻3≤30 · 5 tool uses · 12.3s
 * │    ⎿  reading 2 files…
 * ├─ ✓ Count LOC  #2 · ↻2≤30 · 3 tool uses · 4.0s verified
 * └─ ◦ 2 queued
 * ```
 *
 * Blocking executors already draw live in their tool card, so by default the
 * widget lists background executors only (`mode: "background"`). A finished
 * executor stays for the rest of the turn it finished in; a failed one for two
 * more turns.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, FRAME_MS, statusIcon, stats, type Paint } from "./format.ts";

/**
 * What the widget lists. `all` is the default: a blocking executor also draws
 * its own tool card, but that card scrolls away, and a widget that disagrees
 * with FleetView about how many executors exist reads as a lost executor.
 * `background` hides the blocking ones, which pi-subagents does by default.
 */
export type WidgetMode = "all" | "background" | "off";

const KEY = "pi-orchestrator-executors";
const STATUS_KEY = "pi-orchestrator-executors";
/** Body lines before the rest fold into `+N more`. */
const MAX_LINES = 12;
const ERROR_LINGER_TURNS = 2;

type WidgetUI = Pick<ExtensionUIContext, "setWidget" | "setStatus">;

export function widgetLines(
  records: ExecutorRecord[], paint: Paint, width: number, now = Date.now(),
): string[] {
  const running = records.filter((record) => record.phase === "running" || record.phase === "checking");
  const queued = records.filter((record) => record.phase === "queued");
  const finished = records.filter((record) => !isActive(record));
  if (running.length + queued.length + finished.length === 0) return [];
  const active = running.length + queued.length > 0;
  const color = active ? "accent" : "dim";
  const clip = (line: string) => truncateToWidth(line, width);
  const lines = [clip(`${paint.fg(color, active ? "●" : "○")} ${paint.fg(color, "Executors")}`)];

  const items: string[][] = [];
  for (const record of finished) {
    const failed = record.phase !== "done";
    const outcome = record.outcome ? ` ${paint.fg(failed ? (record.phase === "stopped" ? "dim" : "error") : "dim", record.outcome)}` : "";
    items.push([`${statusIcon(record, paint, now)} ${paint.fg("dim", record.label)}  ${paint.fg("dim", `#${record.id} · ${stats(record, now)}`)}${outcome}`]);
  }
  for (const record of running) {
    items.push([
      `${statusIcon(record, paint, now)} ${paint.bold(record.label)}  ${paint.fg("muted", `#${record.id}`)} ${paint.fg("dim", "·")} ${paint.fg("dim", stats(record, now))}`,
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

  constructor(registry: ExecutorRegistry, mode: WidgetMode = "all") {
    this.registry = registry;
    this.mode = mode;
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
      ? `${[running ? `${running} running` : "", queued ? `${queued} queued` : ""].filter(Boolean).join(", ")} executor${running + queued === 1 ? "" : "s"}`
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
        render: () => widgetLines(this.visible(), theme as Paint, tui.terminal.columns),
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
    this.timer = setInterval(() => this.tui?.requestRender(), FRAME_MS);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }
}
