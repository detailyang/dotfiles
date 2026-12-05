/**
 * The isolated executor: an in-process `Agent` with the coding tools, on the
 * cheaper model, streaming through the host's `modelRegistry.streamSimple`.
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
import { Agent, type AgentTool, type AgentToolResult } from "@earendil-works/pi-agent-core";
import type { Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ResolvedRole } from "./model.ts";
import type { StreamSimple } from "./advisor-runtime.ts";
import { deadline } from "./deadline.ts";
import { UsageLedger } from "./usage.ts";

export type ExecutorStatus = "completed" | "failed" | "cancelled" | "budget_exceeded";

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

export interface ExecutorRequest {
  streamSimple: StreamSimple;
  role: ResolvedRole;
  cwd: string;
  systemPrompt: string;
  task: string;
  maxTurns: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Tools for the executor; tests inject fakes. */
  tools: AgentTool<any>[];
  onProgress?: (progress: ExecutorProgress) => void;
  /** Receives the live agent once, before it starts: the UI reads its messages and steers it. */
  onAgent?: (agent: Agent) => void;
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

/** Wrap tools so that writes and shell use are recorded as they happen. */
export function trackTools(tools: AgentTool<any>[], cwd: string, touched: Set<string>, onShell: () => void): AgentTool<any>[] {
  return tools.map((tool) => {
    if (!WRITE_TOOLS.has(tool.name) && !SHELL_TOOLS.has(tool.name)) return tool;
    const execute = tool.execute;
    return {
      ...tool,
      execute: async (id, params, signal, onUpdate): Promise<AgentToolResult<any>> => {
        if (SHELL_TOOLS.has(tool.name)) onShell();
        const result = await execute(id, params, signal, onUpdate);
        const path = (params as { path?: unknown }).path;
        if (WRITE_TOOLS.has(tool.name) && !result.isError && typeof path === "string" && path) {
          touched.add(resolve(cwd, path.replace(/^@/, "")));
        }
        return result;
      },
    };
  });
}

export async function runExecutor(request: ExecutorRequest): Promise<ExecutorRun> {
  const started = Date.now();
  const ledger = new UsageLedger();
  const touched = new Set<string>();
  let shellUsed = false;
  let turns = 0;
  let toolCalls = 0;
  // Counted on assistant responses: the loop emits no turn_start for the first turn.
  let last: string | undefined;
  let stopReason: string | undefined;
  let budgetHit = false;

  const limit = deadline(request.timeoutMs, request.signal);
  const signal = limit.signal;
  const tools = trackTools(request.tools, request.cwd, touched, () => { shellUsed = true; });

  const agent = new Agent({
    initialState: {
      systemPrompt: request.systemPrompt,
      model: request.role.model,
      thinkingLevel: request.role.thinking,
      tools,
    },
    // Keep the Agent's own signal too: agent.abort() must stop an in-flight request.
    streamFn: (model, context, options?: SimpleStreamOptions) =>
      request.streamSimple(model, context as unknown as Context, {
        ...options, signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal,
      }),
    toolExecution: "sequential",
    // The turn that reaches the cap may finish its tools; the next request must not start.
    finishTurn: (turn) => {
      if (turns < request.maxTurns || turn.toolResults.length === 0) return undefined;
      budgetHit = true;
      stopReason = `Reached the ${request.maxTurns}-turn limit.`;
      return { action: "end" };
    },
  });

  request.onAgent?.(agent);
  const progress = () => request.onProgress?.({ turns, toolCalls, last, touchedFiles: touched.size });
  agent.subscribe((event) => {
    if (event.type === "message_end" && event.message.role === "assistant") {
      turns += 1;
      ledger.add(event.message as never);
      progress();
    } else if (event.type === "tool_execution_start") {
      toolCalls += 1;
      last = describeCall(event.toolName, event.args);
      progress();
    }
  });

  const onAbort = () => agent.abort();
  signal.addEventListener("abort", onAbort, { once: true });
  try {
    await agent.prompt(request.task);
  } catch (error) {
    stopReason ??= error instanceof Error ? error.message : String(error);
  } finally {
    signal.removeEventListener("abort", onAbort);
    limit.dispose();
  }

  const messages = agent.state.messages;
  const final = [...messages].reverse().find((message) => (message as { role?: string }).role === "assistant") as
    { stopReason?: string; errorMessage?: string } | undefined;

  let status: ExecutorStatus = "completed";
  if (budgetHit) status = "budget_exceeded";
  else if (limit.timedOut) {
    status = "budget_exceeded";
    stopReason = `Reached the ${Math.round(request.timeoutMs / 1000)}s time limit.`;
  } else if (request.signal?.aborted) {
    status = "cancelled";
    stopReason = "Cancelled by the user.";
  } else if (final?.stopReason === "error" || final?.stopReason === "aborted" || stopReason) {
    status = "failed";
    stopReason ??= final?.errorMessage ?? "The executor model request failed.";
  }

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
