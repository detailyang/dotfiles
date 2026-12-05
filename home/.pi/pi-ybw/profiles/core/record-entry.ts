/**
 * What a finished executor leaves in the coordinator's session, after
 * pi-subagents' agent-record-entry.
 *
 * The live record is evicted ten minutes after the executor finishes and is
 * gone after a reload or a restart. This entry outlives it: `/executors` lists
 * it under "Earlier", the viewer reopens its `sessionFile`, and `resume`
 * continues it. A resumed run appends a new entry, so the last one for a
 * `sessionId` wins; an entry on an abandoned branch is not this conversation's.
 *
 * The entry lives in the coordinator's session file for good, so it carries a
 * capped task and report, not a second copy of the transcript.
 */
import type { ExecutorStatus } from "./executor-runtime.ts";

export const RECORD_ENTRY_TYPE = "pi-orchestrator:record";
export const TASK_CAP = 2_048;
export const REPORT_CAP = 8_192;

export interface ExecutorRecordEntry {
  /** Stable across restarts; also the resume handle. */
  sessionId: string;
  label: string;
  /** The first 2 KB of the task. */
  task: string;
  status: ExecutorStatus;
  verification?: "verified" | "failed" | "not_independently_verified";
  /** One line, as the UI shows it. */
  outcome?: string;
  startedAt: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  tokens: number;
  model: string;
  thinking: string;
  /** Absent when persistence was off: the outcome survives, the conversation does not. */
  sessionFile?: string;
  /** The first 8 KB of the executor's final report. */
  report?: string;
  /** Paths written by edit/write, relative to the workspace. */
  files?: string[];
}

const STATUSES = new Set(["completed", "failed", "cancelled", "limit_reached"]);

export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

/** Ignore entries written by another version or extension rather than trusting their shape. */
export function isRecordEntry(data: unknown): data is ExecutorRecordEntry {
  if (typeof data !== "object" || data === null) return false;
  const d = data as Record<string, unknown>;
  return typeof d.sessionId === "string" && d.sessionId.length > 0
    && typeof d.label === "string" && typeof d.task === "string"
    && typeof d.status === "string" && STATUSES.has(d.status)
    && typeof d.startedAt === "number" && typeof d.model === "string"
    && (d.sessionFile === undefined || typeof d.sessionFile === "string");
}

type BranchEntry = { type?: string; customType?: string; data?: unknown };

/**
 * Every executor on this branch, latest entry per `sessionId`, oldest first by
 * start time. Walks backwards, as pi-subagents' lookup does, so the last entry
 * for a conversation wins.
 */
export function readRecordEntries(branch: readonly unknown[]): ExecutorRecordEntry[] {
  const seen = new Map<string, ExecutorRecordEntry>();
  for (let index = branch.length - 1; index >= 0; index -= 1) {
    const entry = branch[index] as BranchEntry;
    if (entry?.type !== "custom" || entry.customType !== RECORD_ENTRY_TYPE || !isRecordEntry(entry.data)) continue;
    if (!seen.has(entry.data.sessionId)) seen.set(entry.data.sessionId, entry.data);
  }
  return [...seen.values()].sort((a, b) => a.startedAt - b.startedAt);
}

/**
 * The entry a `resume` handle names: an exact `sessionId`, else a unique
 * prefix of one. An ambiguous prefix names nothing.
 */
export function findRecordEntry(entries: readonly ExecutorRecordEntry[], handle: string): ExecutorRecordEntry | { ambiguous: string[] } | undefined {
  const wanted = handle.trim();
  if (!wanted) return undefined;
  const exact = entries.find((entry) => entry.sessionId === wanted);
  if (exact) return exact;
  const matches = entries.filter((entry) => entry.sessionId.startsWith(wanted));
  if (matches.length > 1) return { ambiguous: matches.map((entry) => entry.sessionId) };
  return matches[0];
}
