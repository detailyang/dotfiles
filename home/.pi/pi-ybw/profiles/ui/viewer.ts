/**
 * Live conversation overlay for one executor, after pi-subagents'
 * conversation-viewer: `[User]` and `[Assistant]` blocks, each tool call drawn
 * by Pi's own ToolExecutionComponent (bash boxes, read line numbers, edit
 * diffs), assistant text as Markdown, and a `▍ reading…` line while the
 * executor works. It follows new output until the user scrolls up.
 *
 * Enter steers the executor; `x` twice stops it; the expand key unfolds tool
 * output; Esc closes, and the executor keeps running.
 */
import { getMarkdownTheme, ToolExecutionComponent } from "@earendil-works/pi-coding-agent";
import {
  Input, Markdown, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi,
  type Component, type Focusable, type MarkdownTheme, type TUI,
} from "@earendil-works/pi-tui";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { isActive, type ExecutorRecord, type ExecutorRegistry } from "../core/executor-registry.ts";
import { activity, EXECUTOR_NAMES, statusIcon, stats, type AgentNames, type Paint } from "./format.ts";

/** Top border, header, two separators, footer, bottom border. */
const CHROME = 6;
const RESULT_MAX_CHARS = 16_000;

type Keys = { matches(data: string, id: string): boolean };
type ToolCall = { type: "toolCall"; id: string; name: string; arguments: unknown };
type ToolResult = Extract<AgentMessage, { role: "toolResult" }>;
type Block = { component: ToolExecutionComponent; result?: ToolResult; rows?: readonly string[]; width?: number };

/** Pi's theme exists only inside a running Pi; tests and embeds fall back to plain text. */
function piTheme(): MarkdownTheme | undefined {
  try {
    const theme = getMarkdownTheme();
    theme.heading("probe");
    return theme;
  } catch {
    return undefined;
  }
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

export class ExecutorViewer implements Component, Focusable {
  focused = false;
  private scroll = 0;
  private follow = true;
  private stopArmed = false;
  private expanded = false;
  private composer: Input | undefined;
  private notice: string | undefined;
  private lastHeight = 10;
  private lastTotal = 0;
  private readonly blocks = new Map<string, Block>();
  private readonly markdown = new WeakMap<object, { md: Markdown; text: string }>();
  private readonly markdownTheme = piTheme();
  private readonly unsubscribe: () => void;
  private readonly tui: TUI;
  private readonly registry: ExecutorRegistry;
  private readonly record: ExecutorRecord;
  private readonly paint: Paint;
  private readonly keys: Keys | undefined;
  private readonly done: () => void;
  private readonly cwd: string;
  private readonly names: AgentNames;

  constructor(
    tui: TUI, registry: ExecutorRegistry, record: ExecutorRecord, paint: Paint, keys: Keys | undefined, cwd: string, done: () => void,
    names: AgentNames = EXECUTOR_NAMES,
  ) {
    this.names = names;
    this.tui = tui;
    this.registry = registry;
    this.record = record;
    this.paint = paint;
    this.keys = keys;
    this.cwd = cwd;
    this.done = done;
    this.unsubscribe = registry.subscribe(() => tui.requestRender());
  }

  private height(): number {
    return Math.max(3, Math.floor(this.tui.terminal.rows * 0.8) - CHROME - (this.composer ? 1 : 0));
  }

  handleInput(data: string): void {
    if (this.composer) {
      this.composer.handleInput(data);
      this.tui.requestRender();
      return;
    }
    const armed = this.stopArmed;
    this.stopArmed = false;
    this.notice = undefined;
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c") || matchesKey(data, "q")) {
      this.close();
      return;
    }
    if (matchesKey(data, "enter") && this.canSteer()) this.openComposer();
    else if (matchesKey(data, "x") && this.canStop()) {
      if (armed) {
        this.registry.stop(this.record.id);
        this.notice = "stopping…";
      } else this.stopArmed = true;
    } else if (this.keys?.matches(data, "app.tools.expand") || matchesKey(data, "ctrl+o")) {
      this.expanded = !this.expanded;
      for (const block of this.blocks.values()) {
        block.component.setExpanded(this.expanded);
        block.rows = undefined;
      }
    } else this.scrollKey(data);
    this.tui.requestRender();
  }

  /** A conversation read back from an earlier session is read-only. */
  private canSteer(): boolean {
    return this.names.steer && !this.record.historical && this.record.phase === "running";
  }

  private canStop(): boolean {
    return !this.record.historical && isActive(this.record);
  }

  private scrollKey(data: string): void {
    const max = Math.max(0, this.lastTotal - this.lastHeight);
    const from = this.follow ? max : this.scroll;
    let next: number | undefined;
    if (matchesKey(data, "up") || matchesKey(data, "k")) next = from - 1;
    else if (matchesKey(data, "down") || matchesKey(data, "j")) next = from + 1;
    else if (matchesKey(data, "pageUp")) next = from - this.lastHeight;
    else if (matchesKey(data, "pageDown") || matchesKey(data, "space")) next = from + this.lastHeight;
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
      if (value.trim()) {
        this.notice = this.registry.steer(this.record.id, value)
          ? `sent — the ${this.names.noun} reads it after its current tool`
          : `not sent: the ${this.names.noun} is no longer running`;
      }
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

  invalidate(): void {
    for (const block of this.blocks.values()) block.rows = undefined;
  }

  dispose(): void {
    this.unsubscribe();
  }

  private markdownLines(message: object, text: string, width: number): string[] {
    if (!this.markdownTheme) return text.split("\n").flatMap((line) => wrapTextWithAnsi(line, width));
    let cached = this.markdown.get(message);
    if (!cached || cached.text !== text) {
      cached = { md: new Markdown(text, 0, 0, this.markdownTheme, undefined, { preserveOrderedListMarkers: true, preserveBackslashEscapes: true }), text };
      this.markdown.set(message, cached);
    }
    return [...cached.md.render(width)];
  }

  private toolLines(call: ToolCall, result: ToolResult | undefined, notRun: string | undefined, width: number): readonly string[] {
    const session = this.record.session as unknown as {
      extensionRunner?: { resolveToolRenderers(name: string, base: () => unknown): unknown };
      getToolDefinition?(name: string): unknown;
    } | undefined;
    if (!this.markdownTheme || !session?.extensionRunner) {
      const mark = !result ? "…" : result.isError ? "✗" : "✓";
      const head = truncateToWidth(this.paint.fg("muted", `  ${mark} ${call.name} ${JSON.stringify(call.arguments)}`), width);
      const body = result ? textOf(result.content).trim().split("\n").slice(0, 6).map((line) => truncateToWidth(this.paint.fg("dim", `    ${line}`), width)) : [];
      return [head, ...body];
    }
    let block = this.blocks.get(call.id);
    let changed = false;
    if (!block) {
      const renderers = session.extensionRunner.resolveToolRenderers(call.name, () => session.getToolDefinition?.(call.name)) ?? {};
      const component = new ToolExecutionComponent(call.name, call.id, call.arguments, { showImages: false }, renderers as never, this.tui, this.cwd);
      component.setExpanded(this.expanded);
      if (notRun && !result) component.updateResult({ content: [{ type: "text", text: notRun }], isError: true });
      block = { component };
      this.blocks.set(call.id, block);
      changed = true;
    }
    if (result && block.result !== result) {
      block.result = result;
      const text = textOf(result.content);
      const content = text.length > RESULT_MAX_CHARS ? [{ type: "text" as const, text: text.slice(0, RESULT_MAX_CHARS) }] : result.content;
      block.component.updateResult({ content, details: result.details, isError: result.isError } as never);
      changed = true;
    }
    if (!changed && block.rows && block.width === width) return block.rows;
    block.rows = block.component.render(width);
    block.width = width;
    return block.rows;
  }

  /** The transcript as lines, pi-subagents' layout. */
  contentLines(width: number): string[] {
    const paint = this.paint;
    const messages = (this.record.session?.messages ?? []) as readonly AgentMessage[];
    if (messages.length === 0) {
      return [paint.fg("accent", "[User]"), ...wrapTextWithAnsi(this.record.task, width), "", paint.fg("dim", "(waiting for first message...)")];
    }
    const results = new Map<string, ToolResult>();
    for (const message of messages) if (message.role === "toolResult") results.set(message.toolCallId, message);
    const lines: string[] = [];
    let separator = false;
    for (const message of messages) {
      if (message.role === "user") {
        const text = textOf(message.content).trim();
        if (!text) continue;
        if (separator) lines.push(paint.fg("dim", "───"));
        lines.push(paint.fg("accent", "[User]"), ...wrapTextWithAnsi(text, width));
      } else if (message.role === "assistant") {
        if (separator) lines.push(paint.fg("dim", "───"));
        lines.push(paint.bold("[Assistant]"));
        const text = message.content.filter((part) => part.type === "text").map((part) => (part as { text: string }).text).join("\n").trim();
        if (text) lines.push(...this.markdownLines(message, text, width));
        const notRun = message.stopReason === "aborted" ? "Operation aborted" : message.stopReason === "error" ? message.errorMessage || "Error" : undefined;
        for (const part of message.content) {
          if (part.type === "toolCall") lines.push(...this.toolLines(part as ToolCall, results.get(part.id), notRun, width));
        }
        if (message.stopReason === "error" && message.errorMessage) lines.push(paint.fg("error", `Error: ${message.errorMessage}`));
      } else continue;
      separator = true;
    }
    if (isActive(this.record)) lines.push("", truncateToWidth(`${paint.fg("accent", "▍ ")}${paint.fg("dim", activity(this.record))}`, width));
    return lines.map((line) => (visibleWidth(line) > width ? truncateToWidth(line, width) : line));
  }

  render(width: number): string[] {
    const paint = this.paint;
    if (width < 8) return [];
    const inner = width - 4;
    const row = (line: string) => `${paint.fg("border", "│")} ${truncateToWidth(line, inner, "…", true)} ${paint.fg("border", "│")}`;
    const record = this.record;

    const header = `${statusIcon(record, paint)} ${paint.bold(record.label)} ${paint.fg("dim", `· ${stats(record)}`)}`;
    const meta = paint.fg("dim", `  ↳ ${record.model}${record.thinking ? ` · ${record.thinking}` : ""}${record.outcome ? ` · ${record.outcome}` : ""}${record.historical ? " · earlier session, read-only" : ""}`);

    const body = this.contentLines(inner);
    const height = this.height();
    this.lastHeight = height;
    this.lastTotal = body.length;
    const max = Math.max(0, body.length - height);
    if (this.follow) this.scroll = max;
    this.scroll = Math.min(this.scroll, max);
    const visible = body.slice(this.scroll, this.scroll + height);
    while (visible.length < height) visible.push("");

    const keys: string[] = [];
    if (this.canSteer()) keys.push("enter steer");
    if (this.canStop()) keys.push(this.stopArmed ? paint.fg("warning", "x again to stop") : "x stop");
    keys.push("ctrl+o expand", "↑↓ scroll", "esc close");
    const more = this.follow ? "" : `  ${paint.fg("accent", `↓ ${max - this.scroll} more`)}`;
    const footer = this.notice ? paint.fg("accent", this.notice) : `${paint.fg("dim", keys.join(" · "))}${more}`;

    const lines = [paint.fg("border", `╭${"─".repeat(width - 2)}╮`), row(header), row(meta), row(paint.fg("dim", "─".repeat(inner))), ...visible.map(row)];
    if (this.composer) lines.push(row(this.composer.render(inner)[0] ?? ""));
    lines.push(row(paint.fg("dim", "─".repeat(inner))), row(footer), paint.fg("border", `╰${"─".repeat(width - 2)}╯`));
    return lines;
  }
}
