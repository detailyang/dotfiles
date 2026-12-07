/**
 * Unified frameless Fleet Dock below the editor, shared by both
 * `pi-orchestrator` and `pi-advisor`.
 *
 * The optional progress badge (`Tasks 2/4`, `1/3 calls`, etc.) is published
 * via `ui.setStatus("pi-profile-badge", ...)` so the border-embedded footer
 * renders it in the editor's bottom border left side without touching the
 * persistent `"pi-profile"` status, leaving only the clean single-line task
 * rows below the editor:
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
import { activity, EXECUTOR_NAMES, rightAlign, statusIcon, type AgentNames, type Paint } from "./format.ts";

const KEY = "pi-profile-dock";
const LINGER_MS = 4_000;
const ERROR_LINGER_TURNS = 2;
const MAX_ROWS = 5;
const MAX_TREE_TASKS = 8;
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

const assignedColors = new Map<number, number>();
const MAX_ASSIGNED_COLORS = 128;

export function executorRgb(id: number, activeIds: ReadonlySet<number>): readonly [number, number, number] {
  const existing = assignedColors.get(id);
  if (existing !== undefined) return EXECUTOR_RGB_PALETTE[existing]!;
  if (assignedColors.size >= MAX_ASSIGNED_COLORS) {
    for (const key of assignedColors.keys()) {
      if (!activeIds.has(key)) assignedColors.delete(key);
    }
  }
  const used = new Set<number>();
  for (const activeId of activeIds) {
    const idx = assignedColors.get(activeId);
    if (idx !== undefined) used.add(idx);
  }
  const unused: number[] = [];
  for (let i = 0; i < EXECUTOR_RGB_PALETTE.length; i++) {
    if (!used.has(i)) unused.push(i);
  }
  const pool = unused.length > 0 ? unused : EXECUTOR_RGB_PALETTE.map((_, i) => i);
  const chosen = pool[Math.floor(Math.random() * pool.length)]!;
  assignedColors.set(id, chosen);
  return EXECUTOR_RGB_PALETTE[chosen]!;
}

function paintRgb(text: string, rgb: readonly [number, number, number], paint: Paint): string {
  if (paint.fg("mdLink", "x") === "x") return text;
  return `\x1b[38;2;${rgb[0]};${rgb[1]};${rgb[2]}m${text}\x1b[39m`;
}

function liveIcon(record: ExecutorRecord, paint: Paint, activeIds: ReadonlySet<number>): string {
  if (record.phase === "running") return paintRgb("●", executorRgb(record.id, activeIds), paint);
  if (record.phase === "checking") return paintRgb("◐", executorRgb(record.id, activeIds), paint);
  return statusIcon(record, paint);
}

const STATUS_KEY = "pi-profile-badge";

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

export interface DockTask {
  id: string;
  title: string;
  status: "pending" | "blocked" | "in_progress" | "completed" | "failed";
  /** Unmet prerequisite task ids (for `waiting on ...`). */
  waitingOn?: string[];
}

export interface DockMeta {
  /** Short header badge, e.g. `Tasks ✓●●○ 1/4` or `1/3 calls`. */
  badge?: string;
  /** Optional footer summary, e.g. `T3 waiting on T2`. */
  footer?: string;
  /** Shared task board items for unified task-tree rendering (Scheme D). */
  tasks?: DockTask[];
}

function compactTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return `${count}`;
}

function padRight(text: string, width: number): string {
  const clipped = truncateToWidth(text, width);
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
  if (record.note || record.phase === "queued" || record.phase === "checking" || record.responseText.trim()) {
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

function selectVisibleTasks(
  tasks: readonly DockTask[],
  executorsByTask: ReadonlyMap<string, ExecutorRecord[]>,
): { visible: DockTask[]; foldedCompleted: number } {
  if (tasks.length <= MAX_TREE_TASKS) return { visible: [...tasks], foldedCompleted: 0 };
  const keep = new Set<string>();
  for (const task of tasks) {
    if (task.status !== "completed" || (executorsByTask.get(task.id)?.length ?? 0) > 0) {
      keep.add(task.id);
    }
  }
  const remaining = Math.max(0, MAX_TREE_TASKS - keep.size);
  if (remaining > 0) {
    const completed = tasks.filter((t) => !keep.has(t.id));
    for (const task of completed.slice(-remaining)) keep.add(task.id);
  }
  const visible = tasks.filter((t) => keep.has(t.id));
  const foldedCompleted = tasks.length - visible.length;
  return { visible, foldedCompleted };
}

/**
 * Order visible executors to match their visual position in `fleetLines`,
 * so keyboard selection (`↓`/`↑`/`Enter`/`x`) skips pure task header lines
 * and steps cleanly across nested and standalone executors.
 */
export function orderedExecutors(rows: ExecutorRecord[], tasks?: readonly DockTask[]): ExecutorRecord[] {
  if (!tasks || tasks.length === 0) return rows;
  const taskIds = new Set(tasks.map((t) => t.id));
  const byTask = new Map<string, ExecutorRecord[]>();
  const orphans: ExecutorRecord[] = [];
  for (const record of rows) {
    if (record.taskId && taskIds.has(record.taskId)) {
      const list = byTask.get(record.taskId) ?? [];
      list.push(record);
      byTask.set(record.taskId, list);
    } else {
      orphans.push(record);
    }
  }
  const { visible } = selectVisibleTasks(tasks, byTask);
  const ordered: ExecutorRecord[] = [];
  for (const task of visible) {
    const children = byTask.get(task.id);
    if (children) ordered.push(...children);
  }
  ordered.push(...orphans);
  return ordered;
}

function renderTaskRow(task: DockTask, hasExecutors: boolean, paint: Paint, width: number): string {
  switch (task.status) {
    case "completed": {
      const left = `  ${paint.fg("success", "✓")} ${paint.fg("dim", `${task.id}  ${task.title}`)}`;
      return rightAlign(left, paint.fg("dim", "done"), width);
    }
    case "in_progress": {
      const left = `  ${paint.fg("mdLink", `● ${task.id}`)}  ${paint.bold(task.title)}`;
      return hasExecutors ? truncateToWidth(left, width) : rightAlign(left, paint.fg("dim", "in progress"), width);
    }
    case "failed": {
      const left = `  ${paint.fg("error", "✗")} ${paint.fg("error", task.id)}  ${task.title}`;
      return rightAlign(left, paint.fg("error", "failed"), width);
    }
    case "blocked": {
      const left = `  ${paint.fg("dim", `○ ${task.id}  ${task.title}`)}`;
      const wait = task.waitingOn?.length ? `waiting on ${task.waitingOn.join(", ")}` : "blocked";
      return rightAlign(left, paint.fg("dim", wait), width);
    }
    case "pending": {
      const left = `  ${paint.fg("dim", `○ ${task.id}  ${task.title}`)}`;
      return rightAlign(left, paint.fg("dim", "ready"), width);
    }
  }
}

function renderExecutorRows(
  entries: Array<{ record: ExecutorRecord; index: number; nested: boolean }>,
  state: FleetState,
  paint: Paint,
  width: number,
  now: number,
): Map<number, string> {
  const result = new Map<number, string>();
  if (entries.length === 0) return result;
  const showMiddle = width >= 54;
  const maxLeftCap = Math.max(18, Math.floor(width * 0.44));
  const activeIds = new Set(entries.filter(({ record }) => isActive(record)).map(({ record }) => record.id));
  const prepared = entries.map(({ record, index, nested }) => {
    const selected = state.active && state.selected === index;
    const active = isActive(record);
    const isDim = !active && !selected && record.phase !== "failed";
    const labelText = isDim ? paint.fg("dim", record.label) : selected ? paint.bold(record.label) : record.label;
    const icon = liveIcon(record, paint, activeIds);
    let left: string;
    if (nested) {
      const chevron = active
        ? paintRgb("›", executorRgb(record.id, activeIds), paint)
        : paint.fg(selected ? "accent" : "dim", "›");
      const prefix = selected
        ? `  ${paint.fg("accent", "┃")} ${chevron} ${icon} `
        : `    ${chevron} ${icon} `;
      left = `${prefix}${labelText}${tagsOf(record, paint)}`;
    } else {
      const gutter = selected ? `${paint.fg("accent", "┃")} ` : "  ";
      left = `${gutter}${icon} ${labelText}${tagsOf(record, paint)}`;
    }
    const tokRaw = record.tokens > 0 ? compactTokens(record.tokens) : "";
    return { record, index, selected, left, tokRaw };
  });

  const maxTokW = prepared.reduce((max, row) => Math.max(max, visibleWidth(row.tokRaw)), 0);
  const formatted = prepared.map((row) => {
    if (!row.tokRaw) return { ...row, right: "" };
    const padded = " ".repeat(Math.max(0, maxTokW - visibleWidth(row.tokRaw))) + row.tokRaw;
    const right = row.selected ? paint.fg("text", padded) : paint.fg("muted", padded);
    return { ...row, right };
  });

  const naturalLeftW = formatted.reduce((max, row) => Math.max(max, visibleWidth(row.left)), 0);
  const maxRightW = formatted.reduce((max, row) => Math.max(max, visibleWidth(row.right)), 0);
  const leftColW = Math.min(maxLeftCap, Math.max(16, naturalLeftW));

  for (const { record, index, left, right } of formatted) {
    if (!showMiddle) {
      result.set(index, right ? rightAlign(left, right, width) : truncateToWidth(left, width));
      continue;
    }
    const leftPart = padRight(left, leftColW);
    if (maxRightW === 0) {
      const midColW = Math.max(10, width - leftColW - 2);
      result.set(index, truncateToWidth(`${leftPart}  ${truncateToWidth(middleStatus(record, paint, now), midColW)}`, width));
      continue;
    }
    const midColW = Math.max(10, width - leftColW - maxRightW - 4);
    const midPart = padRight(middleStatus(record, paint, now), midColW);
    const rightPad = " ".repeat(Math.max(0, maxRightW - visibleWidth(right))) + right;
    result.set(index, truncateToWidth(`${leftPart}  ${midPart}  ${rightPad}`, width));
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
  const tasks = meta?.tasks;
  if ((rows.length === 0 && !meta?.footer && !(tasks && tasks.length > 0)) || width < 12) return [];

  // Scheme D: unified task tree + nested executors when TaskBoard has tasks.
  if (tasks && tasks.length > 0) {
    const taskIds = new Set(tasks.map((t) => t.id));
    const byTask = new Map<string, ExecutorRecord[]>();
    const orphans: ExecutorRecord[] = [];
    for (const record of rows) {
      if (record.taskId && taskIds.has(record.taskId)) {
        const list = byTask.get(record.taskId) ?? [];
        list.push(record);
        byTask.set(record.taskId, list);
      } else {
        orphans.push(record);
      }
    }
    const { visible, foldedCompleted } = selectVisibleTasks(tasks, byTask);
    const execEntries: Array<{ record: ExecutorRecord; index: number; nested: boolean }> = [];
    let execIndex = 0;
    for (const task of visible) {
      for (const record of byTask.get(task.id) ?? []) {
        execEntries.push({ record, index: execIndex++, nested: true });
      }
    }
    for (const record of orphans) {
      execEntries.push({ record, index: execIndex++, nested: false });
    }
    const clampedState: FleetState = {
      ...state,
      selected: execEntries.length > 0 ? Math.min(Math.max(0, execEntries.length - 1), Math.max(0, state.selected)) : 0,
    };
    const renderedExecs = renderExecutorRows(execEntries, clampedState, paint, width, now);

    const lines: string[] = [];
    if (foldedCompleted > 0) {
      lines.push(truncateToWidth(`  ${paint.fg("dim", `✓ ${foldedCompleted} completed`)}`, width));
    }
    let cursor = 0;
    for (const task of visible) {
      const children = byTask.get(task.id) ?? [];
      lines.push(renderTaskRow(task, children.length > 0, paint, width));
      for (let i = 0; i < children.length; i++) {
        lines.push(renderedExecs.get(cursor++)!);
      }
    }
    for (let i = 0; i < orphans.length; i++) {
      lines.push(renderedExecs.get(cursor++)!);
    }
    const queuedCount = rows.filter((r) => r.phase === "queued").length;
    if (queuedCount > 0) {
      lines.push(truncateToWidth(`  ${paint.fg("dim", `◦ ${queuedCount} queued`)}`, width));
    }
    return lines;
  }

  // Flat single-line executor dock (pi-advisor or simple single-step delegate_executor).
  const queuedRows = rows.filter((r) => r.phase === "queued");
  const body: string[] = [];

  // Rows age out between key presses; clamp selection safely.
  const selectedRow = Math.min(Math.max(0, rows.length - 1), Math.max(0, state.selected));
  const visible = Math.min(MAX_ROWS, rows.length);
  const start = selectedRow < visible ? 0 : selectedRow - visible + 1;
  if (start > 0) body.push(rightAlign("", paint.fg("dim", `↑ ${start} more`), width));

  const slice = rows.slice(start, start + visible);
  const rendered = renderExecutorRows(
    slice.map((record, offset) => ({ record, index: start + offset, nested: false })),
    state,
    paint,
    width,
    now,
  );
  for (let offset = 0; offset < slice.length; offset++) {
    body.push(rendered.get(start + offset)!);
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

  private selectableRows(now = Date.now()): ExecutorRecord[] {
    return orderedExecutors(this.rows(now), this.getMeta?.()?.tasks);
  }

  handleKey(data: string): { consume?: boolean } | undefined {
    if (!this.ui || this.state.viewing !== undefined || isKeyRelease(data)) return undefined;
    if (!this.editorHasFocus()) {
      if (this.state.active) this.deactivate();
      return undefined;
    }
    const rows = this.selectableRows();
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
      const index = this.selectableRows().findIndex((record) => record.id === id);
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

  update(): void {
    if (!this.ui) return;
    const rows = this.rows();
    const meta = this.getMeta?.();
    if (rows.length === 0 && !meta?.footer && !hasActiveTasks(meta?.tasks)) {
      this.syncStatus(undefined);
      if (this.registered) this.ui.setWidget(KEY, undefined);
      this.registered = false;
      this.tui = undefined;
      this.deactivate();
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    this.syncStatus(meta?.badge || undefined);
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
