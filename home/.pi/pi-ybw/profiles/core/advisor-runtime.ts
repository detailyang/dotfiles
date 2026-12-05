/**
 * One stateless, tool-free request to the advisor model through the host's
 * `modelRegistry.streamSimple`. No tools are declared (the field is omitted,
 * not `[]`, which some OpenAI-compatible proxies reject), so the advisor can
 * only answer from what it is sent.
 */
import type { AssistantMessage, AssistantMessageEventStream, Context, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ResolvedRole } from "./model.ts";
import { deadline } from "./deadline.ts";
import { UsageLedger } from "./usage.ts";

export type StreamSimple = (model: ResolvedRole["model"], context: Context, options?: SimpleStreamOptions) =>
  AssistantMessageEventStream;

export interface ConsultRequest {
  streamSimple: StreamSimple;
  role: ResolvedRole;
  systemPrompt: string;
  prompt: string;
  maxOutputTokens: number;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Called with the answer text so far, throttled by the caller if needed. */
  onText?: (text: string) => void;
}

export interface ConsultResult {
  text: string;
  message: AssistantMessage;
  ledger: UsageLedger;
  durationMs: number;
}

/** Failure that still carries the usage spent before it, so nothing goes unbilled. */
export class ProfileCallError extends Error {
  readonly ledger: UsageLedger;
  readonly reason: "error" | "aborted" | "timeout" | "empty";
  constructor(message: string, reason: ProfileCallError["reason"], ledger: UsageLedger) {
    super(message);
    this.name = "ProfileCallError";
    this.reason = reason;
    this.ledger = ledger;
  }
}

function answerText(message: AssistantMessage): string {
  return message.content
    .filter((part): part is { type: "text"; text: string } => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim();
}

export async function consult(request: ConsultRequest): Promise<ConsultResult> {
  const started = Date.now();
  const ledger = new UsageLedger();
  const limit = deadline(request.timeoutMs, request.signal);
  const signal = limit.signal;
  const { model, thinking } = request.role;
  const context: Context = {
    systemPrompt: request.systemPrompt,
    messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
  };
  const options: SimpleStreamOptions = {
    signal,
    maxTokens: Math.min(request.maxOutputTokens, model.maxTokens || request.maxOutputTokens),
    ...(model.reasoning && thinking !== "off" ? { reasoning: thinking } : {}),
  };

  let message: AssistantMessage | undefined;
  try {
    const stream = request.streamSimple(model, context, options);
    for await (const event of stream) {
      if (event.type === "text_delta") request.onText?.(answerText(event.partial));
    }
    message = await stream.result();
  } catch (error) {
    const reason = limit.timedOut ? "timeout" : signal.aborted ? "aborted" : "error";
    throw new ProfileCallError(describe(reason, error, request.timeoutMs), reason, ledger);
  } finally {
    limit.dispose();
  }
  ledger.add(message);

  if (message.stopReason === "error" || message.stopReason === "aborted") {
    const reason = limit.timedOut ? "timeout" : message.stopReason === "aborted" ? "aborted" : "error";
    throw new ProfileCallError(describe(reason, message.errorMessage, request.timeoutMs), reason, ledger);
  }
  const text = answerText(message);
  if (!text) {
    const hint = message.stopReason === "length"
      ? " The output limit was spent on reasoning; raise advisor.maxOutputTokens or lower advisor.thinking."
      : "";
    throw new ProfileCallError(`The advisor returned no answer (stop reason: ${message.stopReason}).${hint}`, "empty", ledger);
  }
  return { text, message, ledger, durationMs: Date.now() - started };
}

function describe(reason: "error" | "aborted" | "timeout", cause: unknown, timeoutMs: number): string {
  if (reason === "timeout") return `The advisor timed out after ${Math.round(timeoutMs / 1000)}s.`;
  if (reason === "aborted") return "The advisor request was cancelled.";
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" && cause ? cause : "unknown error";
  return `The advisor request failed: ${detail}`;
}
