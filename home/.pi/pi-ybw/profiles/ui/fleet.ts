/**
 * FleetView below the editor, after pi-subagents' fleet-list:
 *
 * ```
 *   esc to interrupt · ↓ to manage executors
 *
 *   ● main
 * ❯ ○ Find TODOs  #1                                  12s · ↓ 4.2k tokens
 *   ○ Count LOC  #2                                    3s · ↓ 1.1k tokens
 * ```
 *
 * It lists every executor, blocking or background, while it runs and a few
 * seconds after. `↓` at an empty prompt moves the `❯` into the list; `↑`/`↓`
 * select, Enter opens the conversation overlay, Esc or `↑` above `main`
 * returns to the prompt. Any other key returns to the prompt and reaches the
 * editor. All keys go through `onTerminalInput`, gated on an empty prompt.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, truncateToWidth, type TUI } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { elapsedMs, EXECUTOR_NAMES, rightAlign, type AgentNames, type Paint } from "./format.ts";

const KEY = "pi-orchestrator-fleet";
const LINGER_MS = 4_000;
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

function fleetTokens(count: number): string {
  const compact = count >= 1_000_000 ? `${(count / 1_000_000).toFixed(1)}M` : count >= 1_000 ? `${(count / 1_000).toFixed(1)}k` : `${count}`;
  return `↓ ${compact} tokens`;
}

export function fleetLines(
  rows: ExecutorRecord[], state: FleetState, paint: Paint, width: number, now = Date.now(), names: AgentNames = EXECUTOR_NAMES,
): string[] {
  if (rows.length === 0) return [];
  const hint = state.active ? "↑↓ select · enter view · esc back" : `esc to interrupt · ↓ to manage ${names.noun}s`;
  const gutter = (index: number) => (state.active && state.selected === index ? `${paint.fg("accent", "❯")} ` : "  ");
  const dot = (front: boolean) => (front ? paint.fg("accent", "●") : paint.fg("dim", "○"));
  const lines = [truncateToWidth(`  ${paint.fg("dim", hint)}`, width), ""];
  lines.push(truncateToWidth(`${gutter(0)}${dot(state.viewing === undefined)} main`, width));

  // Rows age out between key presses; the selection may point past the end.
  const selectedRow = Math.min(rows.length - 1, Math.max(0, state.selected - 1));
  const visible = Math.min(MAX_ROWS, rows.length);
  const start = selectedRow < visible ? 0 : selectedRow - visible + 1;
  if (start > 0) lines.push(rightAlign("", paint.fg("dim", `↑ ${start} more`), width));
  for (let index = start; index < start + visible; index += 1) {
    const record = rows[index]!;
    const selected = state.active && state.selected === index + 1;
    const label = selected ? paint.fg("text", record.label) : record.label;
    const tag = record.background ? paint.fg("dim", " (bg)") : "";
    const left = `${gutter(index + 1)}${dot(state.viewing === record.id)} ${label}${tag}`;
    const seconds = `${Math.round(elapsedMs(record, now) / 1000)}s`;
    const right = `${seconds} · ${fleetTokens(record.tokens)}`;
    lines.push(rightAlign(left, selected ? paint.fg("text", right) : paint.fg("dim", right), width));
  }
  const below = rows.length - (start + visible);
  if (below > 0) lines.push(rightAlign("", paint.fg("dim", `↓ ${below} more`), width));
  // Pi stacks below-editor widgets directly on its footer.
  lines.push("");
  return lines;
}

export class FleetView {
  private ui: FleetUI | undefined;
  private tui: TUI | undefined;
  private unsubscribeInput: (() => void) | undefined;
  private registered = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  readonly state: FleetState = { active: false, selected: 0 };
  private readonly registry: ExecutorRegistry;
  private readonly open: (id: number) => Promise<void>;
  private readonly names: AgentNames;

  /** `open` shows the overlay and resolves when it closes. */
  constructor(registry: ExecutorRegistry, open: (id: number) => Promise<void>, names: AgentNames = EXECUTOR_NAMES) {
    this.registry = registry;
    this.open = open;
    this.names = names;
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

  rows(now = Date.now()): ExecutorRecord[] {
    // Every executor, queued ones included: this list is the roster, and a
    // queued executor is exactly the one you want to look at.
    return this.registry.list().filter((record) =>
      isActive(record) || record.id === this.state.viewing || (record.endedAt !== undefined && now - record.endedAt < LINGER_MS));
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
    if (rows.length === 0) {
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
        render: (width: number) => fleetLines(this.rows(), this.state, theme as Paint, width, Date.now(), this.names),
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
