/**
 * Pure line builders for the fleet list and the conversation viewer. No TUI
 * state: tests call them with a plain theme.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { describeCall } from "../core/executor-runtime.ts";
import { isActive, type ExecutorRecord } from "../core/executor-registry.ts";

/** The subset of Pi's Theme these renderers use. */
export interface Paint {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function elapsed(record: ExecutorRecord, now = Date.now()): string {
  const from = record.startedAt ?? record.queuedAt;
  const seconds = Math.max(0, Math.round(((record.endedAt ?? now) - from) / 1000));
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function statusIcon(record: ExecutorRecord, paint: Paint, now = Date.now()): string {
  switch (record.phase) {
    case "queued": return paint.fg("dim", "○");
    case "running":
    case "checking": return paint.fg("accent", SPINNER[Math.floor(now / 100) % SPINNER.length]!);
    case "done": return paint.fg("success", "✓");
    case "failed": return paint.fg("error", "✗");
    case "stopped": return paint.fg("warning", "■");
  }
}

/** What the executor is doing now, or how it ended. */
export function activity(record: ExecutorRecord): string {
  switch (record.phase) {
    case "queued": return "queued";
    case "checking": return "running checks";
    case "running": return record.last ? `turn ${record.turns} · ${record.last}` : "starting";
    default: return record.outcome ?? record.phase;
  }
}

/** `left` truncated so `right` stays flush to the edge; never wider than `width`. */
export function rightAlign(left: string, right: string, width: number): string {
  const room = Math.max(0, width - visibleWidth(right) - 1);
  const clipped = truncateToWidth(left, room);
  const gap = Math.max(1, width - visibleWidth(clipped) - visibleWidth(right));
  return truncateToWidth(clipped + " ".repeat(gap) + right, width);
}

export interface FleetView {
  /** Index into `rows`; -1 is `main`. */
  selected: number;
  /** Arrow keys move the selection instead of reaching the editor. */
  focused: boolean;
}

export function fleetLines(rows: ExecutorRecord[], view: FleetView, width: number, paint: Paint, now = Date.now()): string[] {
  if (rows.length === 0) return [];
  const running = rows.filter((record) => isActive(record)).length;
  const hint = view.focused ? "↑↓ select · enter open · x stop · esc back" : "↓ to manage executors";
  const lines = [rightAlign(paint.fg("dim", `  ${running} running`), paint.fg("dim", hint), width)];
  const cursor = (index: number) => (view.focused && view.selected === index ? paint.fg("accent", "❯ ") : "  ");
  lines.push(truncateToWidth(`${cursor(-1)}${view.focused && view.selected === -1 ? paint.bold("main") : paint.fg("dim", "main")}`, width));
  rows.forEach((record, index) => {
    const name = view.focused && view.selected === index ? paint.bold(record.label) : record.label;
    const tag = record.background ? paint.fg("dim", " bg") : "";
    const left = `${cursor(index)}${statusIcon(record, paint, now)} ${paint.fg("dim", `#${record.id}`)} ${name}${tag}  ${paint.fg("muted", activity(record))}`;
    lines.push(rightAlign(left, paint.fg("dim", `${record.toolCalls} tools · ${elapsed(record, now)}`), width));
  });
  return lines;
}

const RESULT_LINES = 6;

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" ? part.text : part?.type === "image" ? "[image]" : "")).join("");
}

function wrap(text: string, width: number, style: (line: string) => string, indent = ""): string[] {
  const out: string[] = [];
  for (const raw of text.replace(/\t/g, "  ").split("\n")) {
    const wrapped = wrapTextWithAnsi(raw, Math.max(1, width - visibleWidth(indent)));
    for (const line of wrapped.length ? wrapped : [""]) out.push(indent + style(line));
  }
  return out;
}

/**
 * The executor's transcript as plain lines: task, replies, and one line per
 * tool call with the head of its result. Thinking is hidden.
 */
export function transcriptLines(messages: readonly AgentMessage[], width: number, paint: Paint): string[] {
  const lines: string[] = [];
  const results = new Map<string, { text: string; isError: boolean }>();
  for (const message of messages) {
    if (message.role === "toolResult") results.set(message.toolCallId, { text: textOf(message.content), isError: message.isError });
  }
  for (const message of messages) {
    if (message.role === "user") {
      lines.push("", paint.fg("accent", paint.bold(lines.length === 0 ? "Task" : "You")));
      lines.push(...wrap(textOf(message.content), width, (line) => line, "  "));
    } else if (message.role === "assistant") {
      for (const part of message.content) {
        if (part.type === "text" && part.text.trim()) {
          lines.push("", ...wrap(part.text.trim(), width, (line) => line));
        } else if (part.type === "toolCall") {
          const result = results.get(part.id);
          const mark = !result ? paint.fg("accent", "…") : result.isError ? paint.fg("error", "✗") : paint.fg("success", "✓");
          lines.push(truncateToWidth(`${mark} ${paint.fg("toolTitle", describeCall(part.name, part.arguments))}`, width));
          if (result?.text.trim()) {
            const body = result.text.trim().split("\n");
            const shown = body.slice(0, RESULT_LINES).map((line) => truncateToWidth(line, Math.max(1, width - 4)));
            for (const line of shown) lines.push(`  ${paint.fg("dim", `│ ${line}`)}`);
            if (body.length > RESULT_LINES) lines.push(`  ${paint.fg("dim", `│ … ${body.length - RESULT_LINES} more lines`)}`);
          }
        }
      }
      if (message.stopReason === "error" && message.errorMessage) lines.push(paint.fg("error", `Error: ${message.errorMessage}`));
    }
  }
  return lines[0] === "" ? lines.slice(1) : lines;
}
