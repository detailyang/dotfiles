/**
 * Text forms shared by the tool card, the widget, FleetView, and the viewer.
 * They follow pi-subagents' agent-widget.ts so the two read the same:
 * `5 tool uses · 33.8k token · 12.3s` and `⎿  reading 2 files…`. Rows carry
 * no executor id or turn count: the label names the executor.
 */
import { truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { isActive, type ExecutorRecord } from "../core/executor-registry.ts";

/**
 * How a profile names its agents in the shared UI. The orchestrator runs
 * executors you can steer; the advisor runs one tool-free request.
 */
export interface AgentNames {
  /** Dock / widget heading, e.g. `Orchestrator` or `Advisor`. */
  title: string;
  /** Singular noun, e.g. `executor` or `advisor`. */
  noun: string;
  /** Present-participle verb for active count, e.g. `running` or `consulting`. */
  activeVerb?: string;
  /** Whether Enter in the viewer sends a steering message. */
  steer: boolean;
}

export const EXECUTOR_NAMES: AgentNames = { title: "Orchestrator", noun: "executor", activeVerb: "running", steer: true };
export const ADVISOR_NAMES: AgentNames = { title: "Advisor", noun: "advisor", activeVerb: "consulting", steer: false };

/** The subset of Pi's Theme these renderers use. */
export interface Paint {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

export function formatMs(ms: number): string {
  return `${(Math.max(0, ms) / 1000).toFixed(1)}s`;
}

export function formatTokens(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
  return `${count} token`;
}

export function elapsedMs(record: ExecutorRecord, now = Date.now()): number {
  return (record.endedAt ?? now) - (record.startedAt ?? record.queuedAt);
}

/** `5 tool uses · 33.8k token · 12.3s`; tools and tokens only once they exist. */
export function stats(record: ExecutorRecord, now = Date.now(), withTime = true): string {
  const parts: string[] = [];
  if (record.toolCalls > 0) parts.push(`${record.toolCalls} tool use${record.toolCalls === 1 ? "" : "s"}`);
  if (record.tokens > 0) parts.push(formatTokens(record.tokens));
  if (withTime) parts.push(formatMs(elapsedMs(record, now)));
  return parts.join(" · ");
}

const TOOL_VERBS: Record<string, string> = {
  read: "reading", bash: "running command", edit: "editing", write: "writing",
  grep: "searching", find: "finding files", ls: "listing", codemode: "codemode",
};

function firstLine(text: string, max = 60): string {
  const line = text.split("\n").find((candidate) => candidate.trim())?.trim() ?? "";
  return line.length <= max ? line : `${line.slice(0, max)}…`;
}

/** What a live executor is doing: `reading 2 files…`, its reply's first line, or `thinking…`. */
export function activity(record: ExecutorRecord): string {
  if (record.note) return record.note;
  if (record.phase === "queued") return "queued — waiting for a free executor slot";
  if (record.phase === "checking") return "running checks…";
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

/** Semantic status icon: `●` running (blue), `◐` checking (amber), `✓` done (green), `✗` failed (red), `■` stopped, `◦` queued. */
export function statusIcon(record: ExecutorRecord, paint: Paint): string {
  switch (record.phase) {
    case "queued": return paint.fg("muted", "◦");
    case "running": return paint.fg("mdLink", "●");
    case "checking": return paint.fg("warning", "◐");
    case "done": return paint.fg("success", "✓");
    case "failed": return paint.fg("error", "✗");
    case "stopped": return paint.fg("dim", "■");
  }
}

/** `left` truncated so `right` stays flush to the edge; never wider than `width`. */
export function rightAlign(left: string, right: string, width: number): string {
  const room = Math.max(0, width - visibleWidth(right) - 1);
  const clipped = truncateToWidth(left, room);
  const gap = Math.max(1, width - visibleWidth(clipped) - visibleWidth(right));
  return truncateToWidth(clipped + " ".repeat(gap) + right, width);
}

export function isLive(record: ExecutorRecord): boolean {
  return isActive(record);
}
