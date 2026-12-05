/**
 * The `● Executors` tree above the editor. `↓` at an empty prompt moves focus
 * into it; `↑`/`↓` select, Enter opens the viewer, `x` twice stops the
 * selected executor, Esc or `↑` past the first row returns to the prompt.
 * Typing at a non-empty prompt is never intercepted.
 *
 * Rows: every active executor, plus finished ones for a short while, plus the
 * one whose viewer is open.
 */
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isKeyRelease, matchesKey, type TUI } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { fleetLines, type FleetView, type Paint } from "./format.ts";
import { ExecutorViewer } from "./viewer.ts";

const WIDGET = "pi-orchestrator-fleet";
const LINGER_MS = 8_000;
const TICK_MS = 80;

type FleetUI = Pick<ExtensionUIContext, "setWidget" | "onTerminalInput" | "getEditorText" | "custom" | "notify">;

export class FleetList {
  private ui: FleetUI | undefined;
  private unsubscribeInput: (() => void) | undefined;
  private readonly unsubscribeRegistry: () => void;
  private tui: TUI | undefined;
  private registered = false;
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly view: FleetView = { selected: 0, focused: false };
  private selectedId: number | undefined;
  private viewing: number | undefined;
  private stopArmed: number | undefined;

  private readonly registry: ExecutorRegistry;

  constructor(registry: ExecutorRegistry) {
    this.registry = registry;
    this.unsubscribeRegistry = registry.subscribe(() => this.update());
  }

  attach(ui: FleetUI): void {
    if (ui === this.ui) return;
    this.unsubscribeInput?.();
    this.ui = ui;
    this.registered = false;
    this.unsubscribeInput = ui.onTerminalInput((data) => this.handleKey(data));
    this.update();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.unsubscribeInput?.();
    this.unsubscribeRegistry();
    if (this.registered) this.ui?.setWidget(WIDGET, undefined);
    this.ui = undefined;
  }

  /** Widget order: started executors oldest first, then the queue. */
  rows(now = Date.now()): ExecutorRecord[] {
    const visible = this.registry.list().filter((record) =>
      isActive(record) || record.id === this.viewing || (record.endedAt !== undefined && now - record.endedAt < LINGER_MS));
    return [...visible.filter((record) => record.phase !== "queued"), ...visible.filter((record) => record.phase === "queued")];
  }

  /** Open the viewer for an executor; resolves when it closes. */
  async open(id: number): Promise<void> {
    const record = this.registry.get(id);
    if (!record || !this.ui || this.viewing !== undefined) return;
    this.viewing = id;
    this.view.focused = false;
    this.update();
    try {
      await this.ui.custom<void>((tui, theme, _keys, done) => new ExecutorViewer(tui, this.registry, record, theme as Paint, () => done()), {
        overlay: true,
        overlayOptions: { anchor: "center", width: "90%", maxHeight: "80%" },
      });
    } finally {
      this.viewing = undefined;
      this.update();
    }
  }

  private syncSelection(rows: ExecutorRecord[]): void {
    const index = this.selectedId === undefined ? -1 : rows.findIndex((record) => record.id === this.selectedId);
    this.view.selected = index >= 0 ? index : Math.max(0, Math.min(this.view.selected, rows.length - 1));
    this.selectedId = rows[this.view.selected]?.id;
  }

  private move(delta: number, rows: ExecutorRecord[]): void {
    this.view.selected = Math.max(0, Math.min(rows.length - 1, this.view.selected + delta));
    this.selectedId = rows[this.view.selected]?.id;
  }

  handleKey(data: string): { consume?: boolean } | undefined {
    if (!this.ui || this.viewing !== undefined || isKeyRelease(data)) return undefined;
    const rows = this.rows();
    if (rows.length === 0) {
      this.view.focused = false;
      return undefined;
    }
    if (!this.view.focused) {
      if (this.ui.getEditorText() !== "" || !matchesKey(data, "down")) return undefined;
      this.view.focused = true;
      this.view.selected = 0;
      this.selectedId = rows[0]!.id;
      this.update();
      return { consume: true };
    }
    this.syncSelection(rows);
    const armed = this.stopArmed;
    this.stopArmed = undefined;
    const selected = rows[this.view.selected];
    if (matchesKey(data, "escape")) this.view.focused = false;
    else if (matchesKey(data, "up")) {
      if (this.view.selected === 0) this.view.focused = false;
      else this.move(-1, rows);
    } else if (matchesKey(data, "down")) this.move(1, rows);
    else if (matchesKey(data, "enter")) {
      if (selected) void this.open(selected.id);
    } else if (matchesKey(data, "x") && selected && isActive(selected)) {
      if (armed === selected.id) {
        this.registry.stop(selected.id);
        this.ui.notify(`Stopping executor #${selected.id}`, "info");
      } else {
        this.stopArmed = selected.id;
        this.ui.notify(`Press x again to stop #${selected.id} ${selected.label}`, "warning");
      }
    } else {
      // Any other key returns to the prompt and reaches the editor.
      this.view.focused = false;
      this.update();
      return undefined;
    }
    this.update();
    return { consume: true };
  }

  update(): void {
    if (!this.ui) return;
    const rows = this.rows();
    if (rows.length === 0) {
      if (this.registered) this.ui.setWidget(WIDGET, undefined);
      this.registered = false;
      this.view.focused = false;
      if (this.timer) clearInterval(this.timer);
      this.timer = undefined;
      return;
    }
    if (!this.timer) {
      this.timer = setInterval(() => this.update(), TICK_MS);
      // A spinner must never keep Pi (or a test) alive.
      this.timer.unref?.();
    }
    if (this.registered) {
      this.tui?.requestRender();
      return;
    }
    this.registered = true;
    this.ui.setWidget(WIDGET, (tui, theme) => {
      this.tui = tui;
      return {
        render: (width: number) => {
          const current = this.rows();
          this.syncSelection(current);
          return fleetLines(current, this.view, width, theme as Paint);
        },
        invalidate: () => {},
      };
    }, { placement: "aboveEditor" });
  }
}
