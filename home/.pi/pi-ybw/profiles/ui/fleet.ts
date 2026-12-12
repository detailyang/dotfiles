/**
 * Shared dock below the editor. Focus follows an executor across task changes,
 * scrolling and expiring rows. Only executor rows accept keyboard actions.
 * The editor border shows the profile's progress badge.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, visibleWidth, type TUI } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, EXECUTOR_NAMES, rightAlign, statusIcon, type AgentNames, type Paint } from "./format.ts";

const KEY = "pi-profile-dock";
const LINGER_MS = 4_000;
const ERROR_LINGER_TURNS = 2;
const MAX_ROWS = 5;
const MAX_TREE_TASKS = 8;
const MAX_TREE_ROWS = 10;
const TICK_MS = 200;

/** 10 high-contrast jewel-tone 24-bit RGB colors readable on both light and dark terminals. */
export const EXECUTOR_RGB_PALETTE: readonly (readonly [number, number, number])[] = [
  [37, 99, 235],   // #2563EB cobalt blue
  [234, 88, 12],   // #EA580C orange
  [124, 58, 237],  // #7C3AED violet
  [5, 150, 105],   // #059669 emerald
  [219, 39, 119],  // #DB2777 rose
  [13, 148, 136],  // #0D9488 teal
  [217, 119, 6],   // #D97706 amber
  [79, 70, 229],   // #4F46E5 indigo
  [225, 29, 72],   // #E11D48 crimson
  [2, 132, 199],   // #0284C7 lake blue
];

/** Prefer the same color for each id, resolving collisions within the visible rows. */
function executorRgb(id: number, used: Set<number>): readonly [number, number, number] {
  const size = EXECUTOR_RGB_PALETTE.length;
  let index = (id - 1) % size;
  while (used.size < size && used.has(index)) index = (index + 1) % size;
  used.add(index);
  return EXECUTOR_RGB_PALETTE[index]!;
}

function paintRgb(text: string, rgb: readonly [number, number, number], paint: Paint): string {
  if (paint.fg("mdLink", "x") === "x") return text;
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

const STATUS_KEY = "pi-profile-badge";

type FleetUI = Pick<ExtensionUIContext, "setWidget" | "onTerminalInput" | "getEditorText"> &
  Partial<Pick<ExtensionUIContext, "setStatus">>;

export interface FleetState {
  /** Undefined while the prompt has focus. */
  selectedId?: number;
  /** The executor whose overlay is open. */
  viewing?: number;
}

export interface DockTask {
  id: string;
  title: string;
  status: "pending" | "blocked" | "in_progress" | "completed" | "failed";
  /** Unmet prerequisite task ids (for `waiting on ...`). */
  waitingOn?: string[];
}

export interface DockMeta {
  /** Editor border badge, e.g. `Tasks 1/4` or `1/3 calls`. */
  badge?: string;
  /** Optional footer summary, e.g. `T3 waiting on T2`. */
  footer?: string;
  /** Shared task board in creation order. */
  tasks?: DockTask[];
}

function compactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

function padRight(text: string, width: number): string {
  const clipped = truncateToWidth(text, width, "…");
  const gap = Math.max(0, width - visibleWidth(clipped));
  return clipped + " ".repeat(gap);
}

const READ_INSPECT_TOOLS = new Set(["read", "grep", "find", "ls"]);

function middleStatus(record: ExecutorRecord, paint: Paint, now: number): string {
  if (!isActive(record)) {
    const text = record.outcome ?? record.phase;
    return paint.fg(record.phase === "failed" ? "error" : "dim", text);
  }
  if (record.activeTools.size > 0) {
    const tools = [...record.activeTools.values()];
    if (tools.includes("codemode")) return paint.fg("accent", activity(record));
    if (tools.every((name) => READ_INSPECT_TOOLS.has(name))) return paint.fg("mdLink", activity(record));
    return paint.fg("dim", activity(record));
  }
  if (record.phase === "queued") return paint.fg("dim", "queued");
  if (record.note || record.phase === "checking" || record.responseText.trim()) {
    return paint.fg("dim", activity(record));
  }
  const dots = ".".repeat((Math.floor(now / 500) % 3) + 1);
  return paint.fg("muted", `thinking${dots}`);
}

function tagsOf(record: ExecutorRecord, paint: Paint): string {
  return record.mode === "readonly" ? ` ${paint.fg("muted", "RO")}` : "";
}

function hasActiveTasks(tasks?: readonly DockTask[]): boolean {
  return Boolean(tasks?.some((t) => t.status !== "completed"));
}

type ExecutorRow = { record: ExecutorRecord; nested: boolean };
type DockRow = ExecutorRow | { task: DockTask; hasExecutors: boolean };

/** Drawing and keyboard navigation share one order, including unassigned executors. */
function layout(rows: ExecutorRecord[], tasks: readonly DockTask[] = []): { items: DockRow[]; foldedCompleted: number } {
  const byTask = new Map<string, ExecutorRecord[]>(tasks.map((task) => [task.id, []]));
  const standalone: ExecutorRecord[] = [];
  for (const record of rows) {
    const group = record.taskId ? byTask.get(record.taskId) : undefined;
    (group ?? standalone).push(record);
  }
  const items: DockRow[] = [];
  let foldedCompleted = 0;
  for (const task of tasks) {
    const children = byTask.get(task.id)!;
    if (task.status === "completed" && !children.length && tasks.length - foldedCompleted > MAX_TREE_TASKS) {
      foldedCompleted++;
      continue;
    }
    items.push({ task, hasExecutors: children.length > 0 });
    for (const record of children) items.push({ record, nested: true });
  }
  for (const record of standalone) items.push({ record, nested: false });
  return { items, foldedCompleted };
}

function isExecutorRow(row: DockRow): row is ExecutorRow {
  return "record" in row;
}

function singleLine(text: string): string {
  return text.replace(/[\r\n\t]+/g, " ");
}

/** Reserve room for the selection marker, status icon and label before showing metadata. */
function dockColumns(left: string, right: string, width: number): string {
  const room = width - visibleWidth(right) - 1;
  if (!right || room < 12) return truncateToWidth(left, width, "…");
  return rightAlign(truncateToWidth(left, room, "…"), right, width);
}

function renderTaskRow(task: DockTask, hasExecutors: boolean, paint: Paint, width: number): string {
  const title = singleLine(task.title);
  const id = singleLine(task.id);
  switch (task.status) {
    case "completed": {
      const left = `  ${paint.fg("success", "✓")} ${paint.fg("dim", `${id}  ${title}`)}`;
      return dockColumns(left, paint.fg("dim", "done"), width);
    }
    case "in_progress": {
      const left = `  ${paint.fg("mdLink", `● ${id}`)}  ${paint.bold(title)}`;
      return hasExecutors ? truncateToWidth(left, width, "…") : dockColumns(left, paint.fg("dim", "in progress"), width);
    }
    case "failed": {
      const left = `  ${paint.fg("error", "✗")} ${paint.fg("error", id)}  ${title}`;
      return dockColumns(left, paint.fg("error", "failed"), width);
    }
    case "blocked": {
      const left = `  ${paint.fg("dim", `○ ${id}  ${title}`)}`;
      const deps = task.waitingOn?.map(singleLine) ?? [];
      const full = deps.length ? `waiting on ${deps.join(", ")}` : "blocked";
      const compact = deps.length ? `← ${deps[0]}${deps.length > 1 ? ` +${deps.length - 1}` : ""}` : "blocked";
      const wait = visibleWidth(full) <= width * 0.5 ? full : compact;
      const suffix = truncateToWidth(wait, Math.floor(width * 0.5), "…");
      return dockColumns(left, paint.fg("dim", suffix), width);
    }
    case "pending": {
      const left = `  ${paint.fg("dim", `○ ${id}  ${title}`)}`;
      return hasExecutors ? truncateToWidth(left, width, "…") : dockColumns(left, paint.fg("dim", "ready"), width);
    }
  }
}

function renderExecutorRows(
  entries: ExecutorRow[],
  state: FleetState,
  paint: Paint,
  width: number,
  now: number,
): Map<number, string> {
  const result = new Map<number, string>();
  if (entries.length === 0) return result;
  const used = new Set<number>();
  const prepared = entries.map(({ record, nested }) => {
    const selected = state.selectedId === record.id;
    const active = isActive(record);
    const dim = !active && !selected && record.phase !== "failed";
    const text = singleLine(record.label);
    const label = dim ? paint.fg("dim", text) : selected ? paint.bold(text) : text;
    const rgb = active ? executorRgb(record.id, used) : undefined;
    const icon = rgb && record.phase === "running" ? paintRgb("●", rgb, paint)
      : rgb && record.phase === "checking" ? paintRgb("◐", rgb, paint) : statusIcon(record, paint);
    const gutter = selected ? `${paint.fg("accent", "┃")} ` : "  ";
    let prefix = gutter;
    if (nested) {
      const chevron = rgb ? paintRgb("›", rgb, paint) : paint.fg(selected ? "accent" : "dim", "›");
      prefix = `  ${gutter}${chevron} `;
    }
    const left = `${prefix}${icon} ${label}${tagsOf(record, paint)}`;
    const right = record.tokens > 0 ? paint.fg(selected ? "text" : "muted", compactTokens(record.tokens)) : "";
    return { record, left, right };
  });

  const maxLeft = Math.max(16, ...prepared.map(({ left }) => visibleWidth(left)));
  const leftWidth = Math.min(Math.ceil(width * 0.44), maxLeft);
  const rightWidth = Math.max(...prepared.map(({ right }) => visibleWidth(right)));
  const middleWidth = width - leftWidth - 2 - (rightWidth ? rightWidth + 2 : 0);
  for (const { record, left, right } of prepared) {
    if (width < 40) {
      result.set(record.id, dockColumns(left, right, width));
      continue;
    }
    const middle = truncateToWidth(singleLine(middleStatus(record, paint, now)), middleWidth, "…");
    const body = `${padRight(left, leftWidth)}  ${middle}`;
    result.set(record.id, right ? rightAlign(body, right, width) : body);
  }
  return result;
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
  if (width < 12) return [];
  const { items, foldedCompleted } = layout(rows, meta?.tasks);
  const queued = rows.filter((record) => record.phase === "queued").length;
  const footer = singleLine([queued ? `${queued} queued` : "", meta?.footer].filter(Boolean).join(" · "));
  const limit = meta?.tasks?.length ? MAX_TREE_ROWS - (footer ? 1 : 0) : MAX_ROWS;
  let focus = items.findIndex((row) => isExecutorRow(row) && row.record.id === state.selectedId);
  if (focus < 0) focus = items.findIndex((row) => isExecutorRow(row) && isActive(row.record));
  if (focus < 0) focus = items.findIndex((row) => !isExecutorRow(row) && row.task.status !== "completed");

  // Keep a task and its first executor together at both edges of the window.
  let start = Math.max(0, Math.min(items.length - limit, focus - Math.floor(limit / 2)));
  const previous = items[start - 1];
  if (previous && !isExecutorRow(previous) && previous.hasExecutors) start += start + limit === items.length ? 1 : -1;
  let end = Math.min(items.length, start + limit);
  const last = items[end - 1];
  if (last && !isExecutorRow(last) && last.hasExecutors) end--;
  const visible = items.slice(start, end);
  const rendered = renderExecutorRows(visible.filter(isExecutorRow), state, paint, width, now);
  const lines: string[] = [];
  if (start > 0) lines.push(rightAlign("", paint.fg("dim", `↑ ${start} more`), width));
  else if (foldedCompleted) lines.push(truncateToWidth(`  ${paint.fg("dim", `✓ ${foldedCompleted} completed`)}`, width));
  for (const row of visible) {
    lines.push(isExecutorRow(row) ? rendered.get(row.record.id)! : renderTaskRow(row.task, row.hasExecutors, paint, width));
  }
  if (end < items.length) lines.push(rightAlign("", paint.fg("dim", `↓ ${items.length - end} more`), width));
  if (footer) lines.push(truncateToWidth(`  ${paint.fg("dim", `◦ ${footer}`)}`, width));
  return lines;
}

export class FleetView {
  private ui: FleetUI | undefined;
  private tui: TUI | undefined;
  private unsubscribeInput: (() => void) | undefined;
  private registered = false;
  private lastStatus: string | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private turn = 0;
  private readonly failedAt = new WeakMap<ExecutorRecord, number>();
  readonly state: FleetState = {};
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
    this.turn++;
    this.update();
  }

  rows(now = Date.now()): ExecutorRecord[] {
    return this.registry.list().filter((record) => {
      if (isActive(record) || record.id === this.state.viewing) return true;
      if (record.endedAt === undefined) return false;
      if (now - record.endedAt < LINGER_MS) {
        if (record.phase === "failed" && !this.failedAt.has(record)) this.failedAt.set(record, this.turn);
        return true;
      }
      const failedAt = this.failedAt.get(record);
      return failedAt !== undefined && this.turn - failedAt <= ERROR_LINGER_TURNS;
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
      this.state.selectedId = undefined;
      return undefined;
    }
    const { selectedId } = this.state;
    if (selectedId === undefined && (this.ui.getEditorText() !== "" || !(matchesKey(data, "down") || matchesKey(data, "left")))) {
      return undefined;
    }
    const { items } = layout(this.rows(), this.getMeta?.()?.tasks);
    const rows = items.filter(isExecutorRow);
    const index = rows.findIndex(({ record }) => record.id === selectedId);
    if (selectedId === undefined) {
      if (!rows.length) return undefined;
      this.state.selectedId = rows[0]!.record.id;
    } else if (index < 0) {
      // The target disappeared between a render and a key press.
      this.state.selectedId = undefined;
    } else if (matchesKey(data, "down")) {
      this.state.selectedId = rows[index + 1]?.record.id ?? selectedId;
    } else if (matchesKey(data, "up")) {
      this.state.selectedId = rows[index - 1]?.record.id;
    } else if (matchesKey(data, "enter")) {
      void this.view(selectedId);
    } else if (matchesKey(data, "x")) {
      this.registry.stop(selectedId);
    } else {
      this.state.selectedId = undefined;
      this.update();
      return matchesKey(data, "escape") ? { consume: true } : undefined;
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
      this.update();
    }
  }

  private syncStatus(next: string | undefined): void {
    if (next === this.lastStatus) return;
    this.lastStatus = next;
    this.ui?.setStatus?.(STATUS_KEY, next);
  }

  update(): void {
    if (!this.ui) return;
    const now = Date.now();
    const rows = this.rows(now);
    if (this.state.selectedId !== undefined && !rows.some((record) => record.id === this.state.selectedId)) {
      this.state.selectedId = undefined;
    }
    const meta = this.getMeta?.();
    // A task board can outlive every executor. Only live or expiring rows need ticks.
    const ticking = rows.some((record) => record.endedAt === undefined || now - record.endedAt < LINGER_MS);
    if (!ticking && this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (rows.length === 0 && !meta?.footer && !hasActiveTasks(meta?.tasks)) {
      this.syncStatus(undefined);
      if (this.registered) this.ui.setWidget(KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      return;
    }
    this.syncStatus(meta?.badge || undefined);
    if (ticking && !this.timer) {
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
