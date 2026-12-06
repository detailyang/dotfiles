/**
 * Unified Fleet Dock below the editor (Option C), shared by both
 * `pi-orchestrator` and `pi-advisor`.
 *
 * ```
 * ╭──────────────────────────────────────────────────────────────────────────╮
 * │ ● Orchestrator  1 running · Tasks 2/4        ↓ manage · enter view · x stop │
 * ├──────────────────────────────────────────────────────────────────────────┤
 * │   ● main                                                                 │
 * │ ❯ ⠹ Recent changes inventory v2 (ro)  ⎿ thinking…      10t · 11.1k · 16s │
 * │   ■ Inventory recent changes          stopped          13t · 12.7k · 20s │
 * ├──────────────────────────────────────────────────────────────────────────┤
 * │ ◦ 1 queued · T3 waiting on T2                                            │
 * ╰──────────────────────────────────────────────────────────────────────────╯
 * ```
 *
 * `↓` or `←` at an empty prompt moves `❯` into the dock; `↑`/`↓` select,
 * `Enter` opens the live conversation overlay, `x` stops the selected active
 * agent, and `Esc` or `↑` above `main` returns to the prompt.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, elapsedMs, EXECUTOR_NAMES, rightAlign, statusIcon, type AgentNames, type Paint } from "./format.ts";

const KEY = "pi-profile-dock";
const LINGER_MS = 4_000;
const ERROR_LINGER_TURNS = 2;
const MAX_ROWS = 5;
const TICK_MS = 200;

type FleetUI = Pick<ExtensionUIContext, "setWidget" | "onTerminalInput" | "getEditorText">;

export interface FleetState {
  /** Arrow keys navigate the list. */
  active: boolean;
  /** 0 is `main`, 1..N the rows. */
  selected: number;
  /** The executor whose overlay is open. */
  viewing?: number;
}

export interface DockMeta {
  /** Short header badge, e.g. `Tasks 2/4` or `1/3 calls`. */
  badge?: string;
  /** Optional footer summary, e.g. `T3 waiting on T2`. */
  footer?: string;
}

function compactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

function compactStats(record: ExecutorRecord, now: number): string {
  const parts: string[] = [];
  if (record.toolCalls > 0) parts.push(`${record.toolCalls}t`);
  if (record.tokens > 0) parts.push(compactTokens(record.tokens));
  parts.push(`${Math.round(elapsedMs(record, now) / 1000)}s`);
  return parts.join(" · ");
}

function padRight(text: string, width: number): string {
  const clipped = truncateToWidth(text, width);
  const gap = Math.max(0, width - visibleWidth(clipped));
  return clipped + " ".repeat(gap);
}

function middleStatus(record: ExecutorRecord, paint: Paint): string {
  if (isActive(record)) return paint.fg("dim", `⎿ ${activity(record)}`);
  const text = record.outcome ?? record.phase;
  return paint.fg(record.phase === "failed" ? "error" : "dim", text);
}

function tagsOf(record: ExecutorRecord, paint: Paint): string {
  const parts: string[] = [];
  if (record.mode === "readonly") parts.push("(ro)");
  if (record.background) parts.push("(bg)");
  return parts.length ? ` ${paint.fg("dim", parts.join(" "))}` : "";
}

export function fleetLines(
  rows: ExecutorRecord[],
  state: FleetState,
  paint: Paint,
  width: number,
  now = Date.now(),
  names: AgentNames = EXECUTOR_NAMES,
  meta?: DockMeta,
): string[] {
  if ((rows.length === 0 && !meta?.footer) || width < 12) return [];
  const inner = width - 4;
  const border = (s: string) => paint.fg("border", s);
  const frame = (content: string) => `${border("│")} ${padRight(content, inner)} ${border("│")}`;
  const top = border(`╭${"─".repeat(width - 2)}╮`);
  const sep = border(`├${"─".repeat(width - 2)}┤`);
  const bottom = border(`╰${"─".repeat(width - 2)}╯`);

  const activeRows = rows.filter((r) => r.phase === "running" || r.phase === "checking");
  const queuedRows = rows.filter((r) => r.phase === "queued");
  const hasActive = activeRows.length + queuedRows.length > 0;
  const verb = names.activeVerb ?? "running";
  const headParts = [
    `${paint.fg(hasActive ? "accent" : "dim", hasActive ? "●" : "○")} ${paint.bold(names.title)}`,
    activeRows.length > 0 ? paint.fg("accent", `${activeRows.length} ${verb}`) : "",
    meta?.badge ? paint.fg("dim", meta.badge) : "",
  ].filter(Boolean);
  const headerLeft = headParts.length > 1
    ? `${headParts[0]}  ${headParts.slice(1).join(paint.fg("dim", " · "))}`
    : headParts[0]!;
  const hint = state.active
    ? "↑↓ select · enter view · x stop · esc back"
    : "↓ manage · enter view · x stop";
  const header = rightAlign(headerLeft, paint.fg("dim", hint), inner);

  const gutter = (index: number) => (state.active && state.selected === index ? `${paint.fg("accent", "❯")} ` : "  ");
  const mainDot = (front: boolean) => (front ? paint.fg("accent", "●") : paint.fg("dim", "○"));

  const body: string[] = [
    truncateToWidth(`${gutter(0)}${mainDot(state.viewing === undefined)} main`, inner),
  ];

  // Rows age out between key presses; clamp selection safely.
  const selectedRow = Math.min(Math.max(0, rows.length - 1), Math.max(0, state.selected - 1));
  const visible = Math.min(MAX_ROWS, rows.length);
  const start = selectedRow < visible ? 0 : selectedRow - visible + 1;
  if (start > 0) body.push(rightAlign("", paint.fg("dim", `↑ ${start} more`), inner));

  const showMiddle = inner >= 54;
  for (let index = start; index < start + visible; index += 1) {
    const record = rows[index]!;
    const selected = state.active && state.selected === index + 1;
    const isDim = !isActive(record) && !selected && record.phase !== "failed";
    const labelText = isDim ? paint.fg("dim", record.label) : selected ? paint.bold(record.label) : record.label;
    const left = `${gutter(index + 1)}${statusIcon(record, paint)} ${labelText}${tagsOf(record, paint)}`;
    const rightRaw = compactStats(record, now);
    const right = selected ? paint.fg("text", rightRaw) : paint.fg("dim", rightRaw);

    if (!showMiddle) {
      body.push(rightAlign(left, right, inner));
      continue;
    }

    const rightW = visibleWidth(right);
    const leftColW = Math.max(18, Math.floor((inner - rightW - 4) * 0.56));
    const midColW = Math.max(10, inner - leftColW - rightW - 4);
    const leftPart = padRight(left, leftColW);
    const midPart = padRight(middleStatus(record, paint), midColW);
    body.push(truncateToWidth(`${leftPart}  ${midPart}  ${right}`, inner));
  }

  const below = rows.length - (start + visible);
  if (below > 0) body.push(rightAlign("", paint.fg("dim", `↓ ${below} more`), inner));

  const lines = [top, frame(header), sep, ...body.map(frame)];
  const footerParts: string[] = [];
  if (queuedRows.length > 0) footerParts.push(`${queuedRows.length} queued`);
  if (meta?.footer) footerParts.push(meta.footer);
  if (footerParts.length > 0) {
    lines.push(sep, frame(paint.fg("dim", `◦ ${footerParts.join(" · ")}`)));
  }
  lines.push(bottom);
  return lines;
}

export class FleetView {
  private ui: FleetUI | undefined;
  private tui: TUI | undefined;
  private unsubscribeInput: (() => void) | undefined;
  private registered = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  /** Turns each finished record has been visible for (aged by `onTurn`). */
  private readonly age = new Map<number, number>();
  readonly state: FleetState = { active: false, selected: 0 };
  private readonly registry: ExecutorRegistry;
  private readonly open: (id: number) => Promise<void>;
  private readonly names: AgentNames;
  private readonly getMeta?: () => DockMeta | undefined;

  /** `open` shows the overlay and resolves when it closes. */
  constructor(
    registry: ExecutorRegistry,
    open: (id: number) => Promise<void>,
    names: AgentNames = EXECUTOR_NAMES,
    getMeta?: () => DockMeta | undefined,
  ) {
    this.registry = registry;
    this.open = open;
    this.names = names;
    this.getMeta = getMeta;
    registry.subscribe(() => this.update());
  }

  attach(ui: FleetUI): void {
    if (ui === this.ui) return;
    this.unsubscribeInput?.();
    this.ui = ui;
    this.registered = false;
    this.unsubscribeInput = ui.onTerminalInput((data) => this.handleKey(data));
    this.update();
  }

  /** A coordinator turn ended: age finished rows so they drop out cleanly. */
  onTurn(): void {
    for (const [id, turns] of this.age) this.age.set(id, turns + 1);
    this.update();
  }

  rows(now = Date.now()): ExecutorRecord[] {
    return this.registry.list().filter((record) => {
      if (isActive(record) || record.id === this.state.viewing) return true;
      if (record.endedAt === undefined) return false;
      if (now - record.endedAt < LINGER_MS) {
        if (!this.age.has(record.id)) this.age.set(record.id, 0);
        return true;
      }
      const turns = this.age.get(record.id);
      if (turns === undefined) return false;
      return record.phase === "failed" && turns < 1 + ERROR_LINGER_TURNS;
    });
  }

  /** The focused component is Pi's editor, not a dialog or overlay. */
  private editorHasFocus(): boolean {
    const focused = (this.tui as { focusedComponent?: { getText?: unknown; setText?: unknown } } | undefined)?.focusedComponent;
    if (focused == null) return true;
    return typeof focused.getText === "function" && typeof focused.setText === "function";
  }

  handleKey(data: string): { consume?: boolean } | undefined {
    if (!this.ui || this.state.viewing !== undefined || isKeyRelease(data)) return undefined;
    if (!this.editorHasFocus()) {
      if (this.state.active) this.deactivate();
      return undefined;
    }
    const rows = this.rows();
    if (!this.state.active) {
      if (rows.length === 0 || this.ui.getEditorText() !== "" || !(matchesKey(data, "down") || matchesKey(data, "left"))) return undefined;
      this.state.active = true;
      this.state.selected = 1;
      this.update();
      return { consume: true };
    }
    this.state.selected = Math.min(this.state.selected, rows.length);
    if (matchesKey(data, "down")) {
      this.state.selected = Math.min(rows.length, this.state.selected + 1);
    } else if (matchesKey(data, "up")) {
      if (this.state.selected === 0) this.deactivate();
      else this.state.selected -= 1;
    } else if (matchesKey(data, "escape")) {
      this.deactivate();
    } else if (matchesKey(data, "enter")) {
      const record = rows[this.state.selected - 1];
      if (!record) this.deactivate();
      else void this.view(record.id);
    } else if (matchesKey(data, "x")) {
      const record = rows[this.state.selected - 1];
      if (record && isActive(record)) this.registry.stop(record.id);
    } else {
      this.deactivate();
      return undefined;
    }
    this.update();
    return { consume: true };
  }

  async view(id: number): Promise<void> {
    this.state.viewing = id;
    this.update();
    try {
      await this.open(id);
    } finally {
      this.state.viewing = undefined;
      const index = this.rows().findIndex((record) => record.id === id);
      if (index >= 0) this.state.selected = index + 1;
      this.update();
    }
  }

  private deactivate(): void {
    this.state.active = false;
    this.state.selected = 0;
  }

  update(): void {
    if (!this.ui) return;
    const rows = this.rows();
    const meta = this.getMeta?.();
    if (rows.length === 0 && !meta?.footer) {
      if (this.registered) this.ui.setWidget(KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      this.deactivate();
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.update(), TICK_MS);
      this.timer.unref?.();
    }
    if (this.registered) {
      this.tui?.requestRender();
      return;
    }
    this.registered = true;
    this.ui.setWidget(KEY, (tui, theme) => {
      this.tui = tui;
      return {
        render: (width: number) => fleetLines(this.rows(), this.state, theme as Paint, width, Date.now(), this.names, this.getMeta?.()),
        invalidate: () => { this.registered = false; this.tui = undefined; },
      };
    }, { placement: "belowEditor" });
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribeInput?.();
    if (this.registered) this.ui?.setWidget(KEY, undefined);
    this.registered = false;
    this.ui = undefined;
  }
}
