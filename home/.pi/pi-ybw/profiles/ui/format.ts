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

/** `1.7s` under a minute, then `2m05s`. */
export function elapsed(record: ExecutorRecord, now = Date.now()): string {
  const ms = Math.max(0, (record.endedAt ?? now) - (record.startedAt ?? record.queuedAt));
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m${String(seconds % 60).padStart(2, "0")}s`;
}

export function statusIcon(record: ExecutorRecord, paint: Paint, now = Date.now()): string {
  switch (record.phase) {
    case "queued": return paint.fg("muted", "◦");
    case "running":
    case "checking": return paint.fg("accent", SPINNER[Math.floor(now / 80) % SPINNER.length]!);
    case "done": return paint.fg("success", "✓");
    case "failed": return paint.fg("error", "✗");
    case "stopped": return paint.fg("dim", "■");
  }
}

const TOOL_VERBS: Record<string, string> = {
  read: "reading", bash: "running command", edit: "editing", write: "writing",
  grep: "searching", find: "finding files", ls: "listing",
};

function firstLine(text: string, max = 60): string {
  const line = text.split("\n").find((candidate) => candidate.trim())?.trim() ?? "";
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

/** What the executor is doing now, or how it ended. */
export function activity(record: ExecutorRecord): string {
  switch (record.phase) {
    case "queued": return "queued";
    case "checking": return record.note ?? "running checks…";
    case "running": {
      if (record.activeTools.size > 0) {
        const counts = new Map<string, number>();
        for (const name of record.activeTools.values()) {
          const verb = TOOL_VERBS[name] ?? name;
          counts.set(verb, (counts.get(verb) ?? 0) + 1);
        }
        return [...counts].map(([verb, n]) => (n > 1 ? `${verb} ${n} ${verb === "searching" ? "patterns" : "files"}` : verb)).join(", ") + "…";
      }
      return firstLine(record.responseText) || "thinking…";
    }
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
  /** Index into `rows`. */
  selected: number;
  /** Arrow keys move the selection instead of reaching the editor. */
  focused: boolean;
}

/** Most rows the widget draws; the rest fold into one `+N more` line. */
export const MAX_ROWS = 8;

function stats(record: ExecutorRecord, now: number): string {
  const parts: string[] = [];
  if (record.turns > 0) parts.push(`↻${record.turns}`);
  if (record.toolCalls > 0) parts.push(`${record.toolCalls} tool use${record.toolCalls === 1 ? "" : "s"}`);
  parts.push(elapsed(record, now));
  return parts.join(" · ");
}

/**
 * The `● Agents` tree above the editor, after pi-subagents: running executors
 * take two lines (header and `⎿` activity), finished ones one line, queued
 * ones fold into a count.
 */
export function fleetLines(rows: ExecutorRecord[], view: FleetView, width: number, paint: Paint, now = Date.now()): string[] {
  if (rows.length === 0) return [];
  const live = rows.some((record) => record.phase !== "queued" && isActive(record));
  const queued = rows.filter((record) => record.phase === "queued");
  const shown = rows.filter((record) => record.phase !== "queued");
  const hint = view.focused ? "↑↓ select · enter open · x stop · esc back" : "↓ manage";
  const color = live || queued.length ? "accent" : "dim";
  const lines = [rightAlign(`${paint.fg(color, live || queued.length ? "●" : "○")} ${paint.fg(color, "Executors")}`, paint.fg("dim", hint), width)];

  type Item = { head: string; detail?: string };
  const items: Item[] = [];
  for (const record of shown.slice(0, MAX_ROWS)) {
    const selected = view.focused && rows.indexOf(record) === view.selected;
    const cursor = selected ? paint.fg("accent", "❯") : " ";
    const name = paint.bold(selected ? paint.fg("accent", record.label) : record.label);
    const tag = record.background ? paint.fg("dim", " (bg)") : "";
    if (isActive(record)) {
      items.push({
        head: `${cursor}${statusIcon(record, paint, now)} ${name}${tag}  ${paint.fg("muted", `#${record.id}`)} ${paint.fg("dim", "·")} ${paint.fg("dim", stats(record, now))}`,
        detail: paint.fg("dim", `⎿  ${activity(record)}`),
      });
    } else {
      const outcome = record.phase === "done" ? paint.fg("dim", activity(record))
        : paint.fg(record.phase === "failed" ? "error" : "dim", activity(record));
      items.push({ head: `${cursor}${statusIcon(record, paint, now)} ${name}${tag}  ${paint.fg("muted", `#${record.id}`)} ${outcome} ${paint.fg("dim", `· ${stats(record, now)}`)}` });
    }
  }
  const hidden = shown.length - Math.min(shown.length, MAX_ROWS);
  if (hidden > 0) items.push({ head: ` ${paint.fg("dim", `+${hidden} more`)}` });
  if (queued.length > 0) {
    const selected = view.focused && queued.some((record) => rows.indexOf(record) === view.selected);
    items.push({ head: `${selected ? paint.fg("accent", "❯") : " "}${paint.fg("muted", "◦")} ${paint.fg("dim", `${queued.length} queued`)}` });
  }
  items.forEach((item, index) => {
    const last = index === items.length - 1;
    lines.push(truncateToWidth(`${paint.fg("dim", last ? "└─" : "├─")}${item.head}`, width));
    if (item.detail) lines.push(truncateToWidth(`${paint.fg("dim", last ? "  " : "│ ")}    ${item.detail}`, width));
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
