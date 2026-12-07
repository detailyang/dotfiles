/**
 * Every executor this session started, for the widget, FleetView, the viewer,
 * and the tool card.
 *
 * A record outlives its run so the user can still open a finished executor's
 * conversation. Each record owns an AbortController, so stopping one executor
 * from the UI leaves its siblings and the coordinator running.
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ExecutorSession } from "./executor-runtime.ts";

export type ExecutorPhase = "queued" | "running" | "checking" | "done" | "failed" | "stopped";

export interface ExecutorRecord {
  id: number;
  label: string;
  task: string;
  model: string;
  thinking: string;
  background: boolean;
  mode?: "edit" | "readonly";
  /** Shared task board id this executor belongs to, if delegated for a task. */
  taskId?: string;
  phase: ExecutorPhase;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  turns: number;
  maxTurns: number;
  toolCalls: number;
  tokens: number;
  touchedFiles: number;
  /** Tools running now, by call id; shown as `reading…`. */
  readonly activeTools: Map<string, string>;
  /** Text of the reply being streamed now. */
  responseText: string;
  /** Overrides the activity line, e.g. while checks wait for other executors. */
  note?: string;
  /** One-line outcome once finished, e.g. `verified` or `check test failed`. */
  outcome?: string;
  /** The live session; kept after the run so its transcript stays readable. */
  session?: ExecutorSession;
  /** The saved conversation, when persistence is on; addresses it across restarts. */
  sessionFile?: string;
  /** Stable id of the conversation; the numeric `id` is per process. */
  sessionId?: string;
  /** The record entry has been appended, so eviction loses nothing. */
  recorded?: boolean;
  /** Read back from an earlier session: never steered, stopped, or listed live. */
  historical?: boolean;
  readonly controller: AbortController;
}

export type NewExecutor = Pick<ExecutorRecord, "label" | "task" | "model" | "thinking" | "background" | "maxTurns"> & {
  mode?: "edit" | "readonly";
  taskId?: string;
};

export class ExecutorRegistry {
  private readonly records = new Map<number, ExecutorRecord>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;

  create(init: NewExecutor): ExecutorRecord {
    const record: ExecutorRecord = {
      ...init, id: this.nextId++, phase: "queued", queuedAt: Date.now(),
      turns: 0, toolCalls: 0, tokens: 0, touchedFiles: 0, activeTools: new Map(), responseText: "",
      controller: new AbortController(),
    };
    this.records.set(record.id, record);
    this.changed();
    return record;
  }

  get(id: number): ExecutorRecord | undefined {
    return this.records.get(id);
  }

  /** Oldest first. */
  list(): ExecutorRecord[] {
    return [...this.records.values()];
  }

  active(): ExecutorRecord[] {
    return this.list().filter(isActive);
  }

  /** Follow the executor's live activity: running tools, streamed text, usage. */
  track(record: ExecutorRecord, event: AgentSessionEvent): void {
    if (event.type === "tool_execution_start") record.activeTools.set(event.toolCallId, event.toolName);
    else if (event.type === "tool_execution_end") record.activeTools.delete(event.toolCallId);
    else if (event.type === "message_start" && event.message.role === "assistant") record.responseText = "";
    else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      record.responseText += event.assistantMessageEvent.delta;
    } else if (event.type === "message_end" && event.message.role === "assistant") {
      record.tokens += (event.message as { usage?: { totalTokens?: number } }).usage?.totalTokens ?? 0;
    }
    this.changed();
  }

  update(record: ExecutorRecord, patch: Partial<Omit<ExecutorRecord, "id" | "controller" | "activeTools">>): void {
    Object.assign(record, patch);
    if (!isActive(record)) {
      record.activeTools.clear();
      record.endedAt ??= Date.now();
    }
    this.changed();
  }

  /** Send a message the executor reads before its next model call. */
  steer(id: number, text: string): boolean {
    const record = this.records.get(id);
    const message = text.trim();
    if (!record?.session || record.phase !== "running" || !message) return false;
    void record.session.steer(message);
    return true;
  }

  /** Stop one executor and its checks. */
  stop(id: number): boolean {
    const record = this.records.get(id);
    if (!record || !isActive(record)) return false;
    record.controller.abort();
    return true;
  }

  stopAll(): void {
    for (const record of this.active()) record.controller.abort();
  }

  /** Drop a finished record and its in-memory session; the entry and file remain. */
  evict(id: number): boolean {
    const record = this.records.get(id);
    if (!record || isActive(record)) return false;
    record.session?.dispose();
    this.records.delete(id);
    this.changed();
    return true;
  }

  /**
   * Evict finished records older than `maxAgeMs` whose entry is written, or
   * that never started a session (a queued run that was cancelled leaves no
   * entry). Active records, and ones whose entry is not yet written, stay.
   */
  evictFinished(maxAgeMs: number, now = Date.now(), keep?: (record: ExecutorRecord) => boolean): number[] {
    const evicted: number[] = [];
    for (const record of this.list()) {
      if (isActive(record) || (record.sessionId && !record.recorded) || record.endedAt === undefined || now - record.endedAt < maxAgeMs) continue;
      if (keep?.(record)) continue;
      if (this.evict(record.id)) evicted.push(record.id);
    }
    return evicted;
  }

  dispose(): void {
    this.stopAll();
    for (const record of this.records.values()) record.session?.dispose();
    this.listeners.clear();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  changed(): void {
    for (const listener of this.listeners) listener();
  }
}

export function isActive(record: Pick<ExecutorRecord, "phase">): boolean {
  return record.phase === "queued" || record.phase === "running" || record.phase === "checking";
}
