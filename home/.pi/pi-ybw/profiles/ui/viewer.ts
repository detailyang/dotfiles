/**
 * Live conversation overlay for one executor. It follows new output until the
 * user scrolls up. Enter opens a one-line composer that steers the executor;
 * `x` twice stops it. The overlay stays open after the executor finishes.
 */
import { Input, matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable, type TUI } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, elapsed, statusIcon, transcriptLines, type Paint } from "./format.ts";

/** Rows the frame uses around the transcript: borders, header, separator, footer. */
const CHROME = 5;

export class ExecutorViewer implements Component, Focusable {
  focused = false;
  private scroll = 0;
  private follow = true;
  private stopArmed = false;
  private composer: Input | undefined;
  private notice: string | undefined;
  private readonly unsubscribe: () => void;
  private lastBodyHeight = 10;
  private lastTotal = 0;
  private readonly tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } };
  private readonly registry: ExecutorRegistry;
  private readonly record: ExecutorRecord;
  private readonly paint: Paint;
  private readonly done: () => void;

  constructor(
    tui: Pick<TUI, "requestRender"> & { terminal: { rows: number } },
    registry: ExecutorRegistry, record: ExecutorRecord, paint: Paint, done: () => void,
  ) {
    this.tui = tui;
    this.registry = registry;
    this.record = record;
    this.paint = paint;
    this.done = done;
    this.unsubscribe = registry.subscribe(() => tui.requestRender());
  }

  private bodyHeight(): number {
    return Math.max(3, Math.floor(this.tui.terminal.rows * 0.8) - CHROME - (this.composer ? 1 : 0));
  }

  handleInput(data: string): void {
    if (this.composer) {
      this.composer.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const wasArmed = this.stopArmed;
    this.stopArmed = false;
    this.notice = undefined;
    if (matchesKey(data, "escape") || matchesKey(data, "q")) {
      this.close();
      return;
    }
    if (matchesKey(data, "enter") && this.record.phase === "running") {
      this.openComposer();
    } else if (matchesKey(data, "x") && isActive(this.record)) {
      if (wasArmed) {
        this.registry.stop(this.record.id);
        this.notice = "stopping…";
      } else {
        this.stopArmed = true;
      }
    } else {
      this.scrollKey(data);
    }
    this.tui.requestRender();
  }

  private scrollKey(data: string): void {
    const max = Math.max(0, this.lastTotal - this.lastBodyHeight);
    const page = this.lastBodyHeight;
    const from = this.follow ? max : this.scroll;
    let next: number | undefined;
    if (matchesKey(data, "up") || matchesKey(data, "k")) next = from - 1;
    else if (matchesKey(data, "down") || matchesKey(data, "j")) next = from + 1;
    else if (matchesKey(data, "pageUp")) next = from - page;
    else if (matchesKey(data, "pageDown") || matchesKey(data, "space")) next = from + page;
    else if (matchesKey(data, "home") || matchesKey(data, "g")) next = 0;
    else if (matchesKey(data, "end") || matchesKey(data, "shift+g")) next = max;
    if (next === undefined) return;
    this.scroll = Math.min(max, Math.max(0, next));
    this.follow = this.scroll >= max;
  }

  private openComposer(): void {
    const input = new Input({ prompt: "steer › " });
    input.focused = true;
    input.onSubmit = (value) => {
      this.composer = undefined;
      if (value.trim()) this.notice = this.registry.steer(this.record.id, value) ? "sent; the executor reads it before its next step" : "not sent: the executor is no longer running";
      this.tui.requestRender();
    };
    input.onEscape = () => {
      this.composer = undefined;
      this.tui.requestRender();
    };
    this.composer = input;
  }

  private close(): void {
    this.unsubscribe();
    this.done();
  }

  invalidate(): void {}

  dispose(): void {
    this.unsubscribe();
  }

  render(width: number): string[] {
    const paint = this.paint;
    const inner = Math.max(10, width - 4);
    const frame = (line: string) => `${paint.fg("border", "│")} ${truncateToWidth(line, inner, "…", true)} ${paint.fg("border", "│")}`;
    const record = this.record;

    const title = `${statusIcon(record, paint)} ${paint.fg("dim", `#${record.id}`)} ${paint.bold(record.label)}`;
    const meta = paint.fg("dim", `${record.model} · ${record.turns} turns · ${record.toolCalls} tools · ${elapsed(record)}`);
    const header = `${title}  ${paint.fg("muted", activity(record))}`;
    const headerLine = visibleWidth(header) + visibleWidth(meta) + 2 <= inner ? `${header}  ${meta}` : header;

    const body = transcriptLines(record.agent?.state.messages ?? [{ role: "user", content: record.task, timestamp: 0 }], inner, paint);
    const height = this.bodyHeight();
    this.lastBodyHeight = height;
    this.lastTotal = body.length;
    const max = Math.max(0, body.length - height);
    if (this.follow) this.scroll = max;
    this.scroll = Math.min(this.scroll, max);
    // Short transcripts get a short overlay; long ones scroll inside the cap.
    const visible = body.slice(this.scroll, this.scroll + height);

    const keys: string[] = [];
    if (record.phase === "running") keys.push("enter steer");
    if (isActive(record)) keys.push(this.stopArmed ? paint.fg("warning", "x again to stop") : "x stop");
    keys.push("↑↓ pgup/pgdn scroll", "esc close");
    const below = this.follow ? "" : paint.fg("accent", ` ↓ ${max - this.scroll} more lines`);
    const footer = this.notice ? paint.fg("accent", this.notice) : paint.fg("dim", keys.join(" · ")) + below;

    const lines = [
      paint.fg("border", `╭${"─".repeat(width - 2)}╮`),
      frame(headerLine),
      frame(paint.fg("dim", "─".repeat(inner))),
      ...visible.map(frame),
    ];
    if (this.composer) lines.push(frame(this.composer.render(inner)[0] ?? ""));
    lines.push(frame(footer), paint.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }
}
