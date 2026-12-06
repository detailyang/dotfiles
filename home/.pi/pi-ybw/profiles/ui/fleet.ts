/**
 * Unified frameless Fleet Dock below the editor, shared by both
 * `pi-orchestrator` and `pi-advisor`.
 *
 * The profile title (`Orchestrator`, `Advisor · 1/3 calls`, etc.) is published
 * via `ui.setStatus("pi-profile", ...)` so the border-embedded footer renders it
 * in the editor's bottom border (`── dotfiles (master) · Orchestrator ──`),
 * leaving only the clean single-line task rows below the editor:
 *
 * ```
 *   ● Review fleet.ts rendering (ro)   reading 2 files…     4t · 13.5k · 9s
 *   ◐ Review orchestrator wiring (ro)  running checks…      6t · 13.7k · 12s
 *   ✓ Review tests and policy (ro)     verified             5t · 11.2k · 10s
 * ```
 *
 * `↓` or `←` at an empty prompt moves `❯` into the dock; `↑`/`↓` select,
 * `Enter` opens the live conversation overlay, `x` stops the selected active
 * agent, and `Esc` or `↑` above the first row returns to the prompt.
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

const STATUS_KEY = "pi-profile";

type FleetUI = Pick<ExtensionUIContext, "setWidget" | "onTerminalInput" | "getEditorText"> &
  Partial<Pick<ExtensionUIContext, "setStatus">>;

export interface FleetState {
  /** Arrow keys navigate the list. */
  active: boolean;
  /** 0..N-1 index into the visible rows. */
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
  if (isActive(record)) return paint.fg("dim", activity(record));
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
  _names: AgentNames = EXECUTOR_NAMES,
  meta?: DockMeta,
): string[] {
  if ((rows.length === 0 && !meta?.footer) || width < 12) return [];

  const queuedRows = rows.filter((r) => r.phase === "queued");
  const gutter = (index: number) => (state.active && state.selected === index ? `${paint.fg("accent", "❯")} ` : "  ");

  const body: string[] = [];

  // Rows age out between key presses; clamp selection safely.
  const selectedRow = Math.min(Math.max(0, rows.length - 1), Math.max(0, state.selected));
  const visible = Math.min(MAX_ROWS, rows.length);
  const start = selectedRow < visible ? 0 : selectedRow - visible + 1;
  if (start > 0) body.push(rightAlign("", paint.fg("dim", `↑ ${start} more`), width));

  const slice = rows.slice(start, start + visible);
  const showMiddle = width >= 54;
  const maxLeftCap = Math.max(18, Math.floor(width * 0.44));
  const renderedRows = slice.map((record, offset) => {
    const index = start + offset;
    const selected = state.active && state.selected === index;
    const isDim = !isActive(record) && !selected && record.phase !== "failed";
    const labelText = isDim ? paint.fg("dim", record.label) : selected ? paint.bold(record.label) : record.label;
    const left = `${gutter(index)}${statusIcon(record, paint)} ${labelText}${tagsOf(record, paint)}`;
    const rightRaw = compactStats(record, now);
    const right = selected ? paint.fg("text", rightRaw) : paint.fg("dim", rightRaw);
    return { record, left, right };
  });

  const naturalLeftW = renderedRows.reduce((max, row) => Math.max(max, visibleWidth(row.left)), 0);
  const maxRightW = renderedRows.reduce((max, row) => Math.max(max, visibleWidth(row.right)), 0);
  const leftColW = Math.min(maxLeftCap, Math.max(16, naturalLeftW));

  for (const { record, left, right } of renderedRows) {
    if (!showMiddle) {
      body.push(rightAlign(left, right, width));
      continue;
    }
    const midColW = Math.max(10, width - leftColW - maxRightW - 4);
    const leftPart = padRight(left, leftColW);
    const midPart = padRight(middleStatus(record, paint), midColW);
    const rightPad = " ".repeat(Math.max(0, maxRightW - visibleWidth(right))) + right;
    body.push(truncateToWidth(`${leftPart}  ${midPart}  ${rightPad}`, width));
  }

  const below = rows.length - (start + visible);
  if (below > 0) body.push(rightAlign("", paint.fg("dim", `↓ ${below} more`), width));

  const lines = [...body];
  const footerParts: string[] = [];
  if (queuedRows.length > 0) footerParts.push(`${queuedRows.length} queued`);
  if (meta?.footer) footerParts.push(meta.footer);
  if (footerParts.length > 0) {
    lines.push(truncateToWidth(`  ${paint.fg("dim", `◦ ${footerParts.join(" · ")}`)}`, width));
  }
  return lines;
}

export class FleetView {
  private ui: FleetUI | undefined;
  private tui: TUI | undefined;
  private unsubscribeInput: (() => void) | undefined;
  private registered = false;
  private lastStatus: string | undefined;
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
      this.state.selected = 0;
      this.update();
      return { consume: true };
    }
    this.state.selected = Math.min(Math.max(0, rows.length - 1), this.state.selected);
    if (matchesKey(data, "down")) {
      this.state.selected = Math.min(Math.max(0, rows.length - 1), this.state.selected + 1);
    } else if (matchesKey(data, "up")) {
      if (this.state.selected === 0) this.deactivate();
      else this.state.selected -= 1;
    } else if (matchesKey(data, "escape")) {
      this.deactivate();
    } else if (matchesKey(data, "enter")) {
      const record = rows[this.state.selected];
      if (!record) this.deactivate();
      else void this.view(record.id);
    } else if (matchesKey(data, "x")) {
      const record = rows[this.state.selected];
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
      if (index >= 0) this.state.selected = index;
      this.update();
    }
  }

  private deactivate(): void {
    this.state.active = false;
    this.state.selected = 0;
  }

  private syncStatus(next: string | undefined): void {
    if (next === this.lastStatus) return;
    this.lastStatus = next;
    this.ui?.setStatus?.(STATUS_KEY, next);
  }

  private statusLabel(meta?: DockMeta): string {
    return meta?.badge ? `${this.names.title} · ${meta.badge}` : this.names.title;
  }

  update(): void {
    if (!this.ui) return;
    const rows = this.rows();
    const meta = this.getMeta?.();
    if (rows.length === 0 && !meta?.footer) {
      this.syncStatus(undefined);
      if (this.registered) this.ui.setWidget(KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      this.deactivate();
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    this.syncStatus(this.statusLabel(meta));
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
    this.syncStatus(undefined);
    if (this.registered) this.ui?.setWidget(KEY, undefined);
    this.registered = false;
    this.ui = undefined;
  }
}
