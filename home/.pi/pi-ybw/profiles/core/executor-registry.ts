/**
 * Every executor this session started, for the fleet list and the viewer.
 *
 * A record outlives its run so the user can still open a finished executor's
 * conversation. Each record owns an AbortController, so stopping one executor
 * from the UI leaves its siblings and the coordinator running.
 */
import type { Agent, AgentEvent } from "@earendil-works/pi-agent-core";

export type ExecutorPhase = "queued" | "running" | "checking" | "done" | "failed" | "stopped";

export interface ExecutorRecord {
  id: number;
  label: string;
  task: string;
  model: string;
  background: boolean;
  phase: ExecutorPhase;
  queuedAt: number;
  startedAt?: number;
  endedAt?: number;
  turns: number;
  toolCalls: number;
  touchedFiles: number;
  /** Latest tool call, e.g. `edit src/a.ts`. */
  last?: string;
  /** Tools running now, by call id; the widget shows them as `reading…`. */
  readonly activeTools: Map<string, string>;
  /** Text of the reply being streamed now, for the widget's activity line. */
  responseText: string;
  /** Overrides the activity line while checks wait, e.g. `waiting for 2 executors`. */
  note?: string;
  /** One-line outcome once finished, e.g. `verified` or `failed: check test`. */
  outcome?: string;
  /** The live agent; kept after the run so its transcript stays readable. */
  agent?: Agent;
  readonly controller: AbortController;
}

export class ExecutorRegistry {
  private readonly records = new Map<number, ExecutorRecord>();
  private readonly listeners = new Set<() => void>();
  private nextId = 1;

  create(init: Pick<ExecutorRecord, "label" | "task" | "model" | "background">): ExecutorRecord {
    const record: ExecutorRecord = {
      ...init, id: this.nextId++, phase: "queued", queuedAt: Date.now(),
      turns: 0, toolCalls: 0, touchedFiles: 0, activeTools: new Map(), responseText: "", controller: new AbortController(),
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
    return this.list().filter((record) => isActive(record));
  }

  /** Follow the executor's live activity: running tools and streamed reply text. */
  track(record: ExecutorRecord, event: AgentEvent): void {
    if (event.type === "tool_execution_start") record.activeTools.set(event.toolCallId, event.toolName);
    else if (event.type === "tool_execution_end") record.activeTools.delete(event.toolCallId);
    else if (event.type === "message_start" && event.message.role === "assistant") record.responseText = "";
    else if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
      record.responseText += event.assistantMessageEvent.delta;
    }
    this.changed();
  }

  update(record: ExecutorRecord, patch: Partial<Omit<ExecutorRecord, "id" | "controller" | "activeTools">>): void {
    Object.assign(record, patch);
    if (!isActive(record)) record.activeTools.clear();
    if (!isActive(record) && record.endedAt === undefined) record.endedAt = Date.now();
    this.changed();
  }

  /** Send a message the executor reads before its next model call. */
  steer(id: number, text: string): boolean {
    const record = this.records.get(id);
    const message = text.trim();
    if (!record?.agent || record.phase !== "running" || !message) return false;
    record.agent.steer({ role: "user", content: message, timestamp: Date.now() });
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

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Listeners re-render; call after an agent event that changes the transcript. */
  changed(): void {
    for (const listener of this.listeners) listener();
  }
}

export function isActive(record: Pick<ExecutorRecord, "phase">): boolean {
  return record.phase === "queued" || record.phase === "running" || record.phase === "checking";
}
