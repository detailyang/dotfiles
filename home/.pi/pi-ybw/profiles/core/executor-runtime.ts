/**
 * The isolated executor: an in-memory Pi session with the coding tools, on the
 * cheaper model, through the host's model runtime.
 *
 * Isolation here means context and capability: the executor starts from an
 * empty transcript, loads no extensions or skills, and only the coordinator
 * sees its result. It is not an OS sandbox; it writes to the same workspace.
 *
 * Change tracking needs no Git: successful `edit`/`write` calls record their
 * path, and any `bash` call sets `shellUsed`, because a shell can change files
 * (`sed -i`, generators, `rm`) that no probe sees.
 */
import { resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { ResolvedRole } from "./model.ts";
import { deadline } from "./deadline.ts";
import { UsageLedger } from "./usage.ts";

export type ExecutorStatus = "completed" | "failed" | "cancelled" | "limit_reached";

export interface ExecutorRun {
  status: ExecutorStatus;
  /** The executor's final report, or why it stopped. */
  summary: string;
  touchedFiles: string[];
  shellUsed: boolean;
  turns: number;
  toolCalls: number;
  durationMs: number;
  /** Why the run stopped early, if it did. */
  stopReason?: string;
  ledger: UsageLedger;
}

export interface ExecutorProgress {
  turns: number;
  toolCalls: number;
  /** Latest tool call, e.g. `edit src/a.ts`. */
  last?: string;
  touchedFiles: number;
}

const WRITE_TOOLS = new Set(["edit", "write"]);
const SHELL_TOOLS = new Set(["bash", "powershell"]);

export function describeCall(name: string, args: unknown): string {
  const input = (args ?? {}) as Record<string, unknown>;
  const target = typeof input.path === "string" ? input.path
    : typeof input.command === "string" ? input.command
      : typeof input.pattern === "string" ? input.pattern : "";
  const short = target.replace(/\s+/g, " ").trim();
  return short ? `${name} ${short.length > 80 ? `${short.slice(0, 79)}…` : short}` : name;
}

function lastText(messages: readonly unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as { role?: string; content?: unknown };
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const text = message.content
      .filter((part): part is { type: "text"; text: string } => part?.type === "text" && typeof part.text === "string")
      .map((part) => part.text).join("").trim();
    if (text) return text;
  }
  return "";
}


/** How the session runtime gets its pieces; tests inject fakes. */
export interface SessionFactory {
  create(request: SessionRequest): Promise<ExecutorSession>;
}

/** The part of Pi's AgentSession an executor run uses. */
export interface ExecutorSession {
  readonly messages: readonly AgentMessage[];
  /** Where the conversation is saved; absent for an in-memory session. */
  readonly sessionFile?: string;
  readonly sessionId?: string;
  subscribe(listener: (event: AgentSessionEvent) => void): () => void;
  prompt(text: string): Promise<void>;
  steer(text: string): Promise<unknown>;
  abort(): Promise<void>;
  dispose(): void;
}

export interface SessionRequest {
  cwd: string;
  role: ResolvedRole;
  systemPrompt: string;
  tools: string[];
  /** Write the conversation to a session file, so it outlives this process. */
  persistSession?: boolean;
  /** Continue this saved conversation instead of starting a new one. */
  resumeSessionFile?: string;
}

export interface SessionExecutorRequest {
  sessions: SessionFactory;
  role: ResolvedRole;
  cwd: string;
  systemPrompt: string;
  /** Steered in at the turn cap; without it the executor is simply stopped after the grace turns. */
  wrapUp?: string;
  task: string;
  maxTurns: number;
  /** Turns after the wrap-up message before the run is stopped. */
  graceTurns?: number;
  timeoutMs: number;
  signal?: AbortSignal;
  tools?: string[];
  persistSession?: boolean;
  resumeSessionFile?: string;
  onProgress?: (progress: ExecutorProgress) => void;
  /** Receives the live session once, before the task is sent: the UI reads and steers it. */
  onSession?: (session: ExecutorSession) => void;
  onEvent?: (event: AgentSessionEvent) => void;
}

/**
 * Run the executor in a full Pi session, so the viewer can render its
 * transcript with Pi's own tool components. The session loads no extensions,
 * skills, prompt templates, or context files: the task carries the context.
 *
 * At the turn cap the executor is asked to wrap up (`wrapUp`, from its
 * agent.md); after `graceTurns` more it is stopped. Writes are tracked from tool events, without Git.
 */
export async function runSessionExecutor(request: SessionExecutorRequest): Promise<ExecutorRun> {
  const started = Date.now();
  const ledger = new UsageLedger();
  const touched = new Set<string>();
  const calls = new Map<string, { name: string; path?: string }>();
  const graceTurns = request.graceTurns ?? 3;
  let shellUsed = false;
  let turns = 0;
  let toolCalls = 0;
  let last: string | undefined;
  let stopReason: string | undefined;
  let wrapped = false;
  let limitHit = false;

  const limit = deadline(request.timeoutMs, request.signal);
  const session = await request.sessions.create({
    cwd: request.cwd, role: request.role, systemPrompt: request.systemPrompt, tools: request.tools ?? ["read", "bash", "edit", "write"],
    persistSession: request.persistSession, resumeSessionFile: request.resumeSessionFile,
  });
  const progress = () => request.onProgress?.({ turns, toolCalls, last, touchedFiles: touched.size });
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      turns += 1;
      ledger.add(event.message as never);
      progress();
    } else if (event.type === "tool_execution_start") {
      toolCalls += 1;
      const args = (event.args ?? {}) as { path?: unknown };
      calls.set(event.toolCallId, { name: event.toolName, path: typeof args.path === "string" ? args.path : undefined });
      if (SHELL_TOOLS.has(event.toolName)) shellUsed = true;
      last = describeCall(event.toolName, event.args);
      progress();
    } else if (event.type === "tool_execution_end") {
      const call = calls.get(event.toolCallId);
      if (call && WRITE_TOOLS.has(call.name) && !event.isError && call.path) touched.add(resolve(request.cwd, call.path.replace(/^@/, "")));
      calls.delete(event.toolCallId);
    } else if (event.type === "turn_end") {
      if (!wrapped && turns >= request.maxTurns) {
        wrapped = true;
        if (request.wrapUp) void session.steer(request.wrapUp);
      } else if (wrapped && turns >= request.maxTurns + graceTurns) {
        limitHit = true;
        stopReason = `Reached the ${request.maxTurns}-turn limit and did not wrap up within ${graceTurns} more turns.`;
        void session.abort();
      }
    }
    request.onEvent?.(event);
  });
  request.onSession?.(session);

  const onAbort = () => { void session.abort(); };
  limit.signal.addEventListener("abort", onAbort, { once: true });
  try {
    if (!limit.signal.aborted) await session.prompt(request.task);
  } catch (error) {
    stopReason ??= error instanceof Error ? error.message : String(error);
  } finally {
    limit.signal.removeEventListener("abort", onAbort);
    limit.dispose();
    unsubscribe();
  }

  const messages = session.messages;
  const final = [...messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as
    { stopReason?: string; errorMessage?: string } | undefined;

  let status: ExecutorStatus = "completed";
  if (limitHit) status = "limit_reached";
  else if (limit.timedOut) {
    status = "limit_reached";
    stopReason = `Reached the ${Math.round(request.timeoutMs / 1000)}s time limit.`;
  } else if (request.signal?.aborted) {
    status = "cancelled";
    stopReason = "Cancelled by the user.";
  } else if (final?.stopReason === "error" || final?.stopReason === "aborted" || stopReason) {
    status = "failed";
    stopReason ??= final?.errorMessage ?? "The executor model request failed.";
  }
  if (wrapped && status === "completed") stopReason = `Wrapped up at the ${request.maxTurns}-turn limit.`;

  const text = lastText(messages);
  return {
    status,
    summary: text || stopReason || "(the executor wrote no report)",
    touchedFiles: [...touched].sort(),
    shellUsed,
    turns,
    toolCalls,
    durationMs: Date.now() - started,
    ...(stopReason ? { stopReason } : {}),
    ledger,
  };
}
