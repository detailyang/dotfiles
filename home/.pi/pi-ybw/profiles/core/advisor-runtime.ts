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
  /** Transient-error retries (429/5xx/overloaded/network). Default 0 for direct callers; advisor.ts passes config.maxRetries. */
  maxRetries?: number;
  /** Base backoff delay in ms (default 1500). */
  retryBaseMs?: number;
  /** Called with the answer text so far, throttled by the caller if needed. */
  onText?: (text: string) => void;
  /** Called with transient status updates such as retry notices. */
  onStatus?: (status: string | undefined) => void;
}

export interface ConsultResult {
  text: string;
  message: AssistantMessage;
  ledger: UsageLedger;
  durationMs: number;
  /** True when stopReason was "length" and output may be cut off. */
  truncated: boolean;
  attempts: number;
}

export type AdvisorErrorReason = "error" | "aborted" | "timeout" | "empty" | "rate_limited" | "overloaded" | "context_too_long";

/** Failure that still carries the usage spent before it, so nothing goes unbilled. */
export class ProfileCallError extends Error {
  readonly ledger: UsageLedger;
  readonly reason: AdvisorErrorReason;
  constructor(message: string, reason: AdvisorErrorReason, ledger: UsageLedger) {
    super(message);
    this.name = "ProfileCallError";
    this.reason = reason;
    this.ledger = ledger;
  }
}

export function classifyAdvisorError(detail: string): AdvisorErrorReason {
  const lower = detail.toLowerCase();
  if (/prompt.?too.?long|context.?length|maximum context|too many tokens|request too large|input.?too.?long/.test(lower)) {
    return "context_too_long";
  }
  if (/429|rate.?limit|too.?many.?requests|quota/.test(lower)) return "rate_limited";
  if (/529|overloaded|capacity|503|service unavailable|server.?busy/.test(lower)) return "overloaded";
  return "error";
}

export function isTransientAdvisorError(reason: AdvisorErrorReason, detail: string): boolean {
  if (reason === "rate_limited" || reason === "overloaded") return true;
  if (reason !== "error") return false;
  return /\b(500|502|503|504|529)\b|bad gateway|gateway timeout|econnreset|etimedout|socket hang up|fetch failed|network|premature close|incomplete/i.test(detail);
}

function sleepAbortable(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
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
  const maxRetries = Math.max(0, request.maxRetries ?? 0);
  const retryBaseMs = Math.max(10, request.retryBaseMs ?? 1_500);
  const context: Context = {
    systemPrompt: request.systemPrompt,
    messages: [{ role: "user", content: request.prompt, timestamp: Date.now() }],
  };
  const options: SimpleStreamOptions = {
    signal,
    maxTokens: Math.min(request.maxOutputTokens, model.maxTokens || request.maxOutputTokens),
    ...(model.reasoning && thinking !== "off" ? { reasoning: thinking } : {}),
  };

  try {
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      let message: AssistantMessage | undefined;
      try {
        const stream = request.streamSimple(model, context, options);
        for await (const event of stream) {
          if (event.type === "text_delta") request.onText?.(answerText(event.partial));
        }
        message = await stream.result();
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error ?? "unknown error");
        const reason: AdvisorErrorReason = limit.timedOut ? "timeout" : signal.aborted ? "aborted" : classifyAdvisorError(detail);
        if (attempt <= maxRetries && !signal.aborted && isTransientAdvisorError(reason, detail)) {
          const delay = Math.round(retryBaseMs * (2 ** (attempt - 1)) * (0.85 + Math.random() * 0.3));
          request.onStatus?.(`retrying advisor (${attempt + 1}/${maxRetries + 1}) after ${reason.replace(/_/g, " ")}…`);
          const ok = await sleepAbortable(delay, signal);
          request.onStatus?.(undefined);
          if (ok) continue;
          const abortReason: AdvisorErrorReason = limit.timedOut ? "timeout" : "aborted";
          throw new ProfileCallError(describe(abortReason, error, request.timeoutMs), abortReason, ledger);
        }
        throw new ProfileCallError(describe(reason, error, request.timeoutMs), reason, ledger);
      }

      ledger.add(message);

      if (message.stopReason === "error" || message.stopReason === "aborted") {
        const detail = message.errorMessage ?? "unknown error";
        const reason: AdvisorErrorReason = limit.timedOut
          ? "timeout"
          : message.stopReason === "aborted"
            ? "aborted"
            : classifyAdvisorError(detail);
        if (attempt <= maxRetries && !signal.aborted && isTransientAdvisorError(reason, detail)) {
          const delay = Math.round(retryBaseMs * (2 ** (attempt - 1)) * (0.85 + Math.random() * 0.3));
          request.onStatus?.(`retrying advisor (${attempt + 1}/${maxRetries + 1}) after ${reason.replace(/_/g, " ")}…`);
          const ok = await sleepAbortable(delay, signal);
          request.onStatus?.(undefined);
          if (ok) continue;
          const abortReason: AdvisorErrorReason = limit.timedOut ? "timeout" : "aborted";
          throw new ProfileCallError(describe(abortReason, message.errorMessage, request.timeoutMs), abortReason, ledger);
        }
        throw new ProfileCallError(describe(reason, message.errorMessage, request.timeoutMs), reason, ledger);
      }

      const text = answerText(message);
      if (!text) {
        const hint = message.stopReason === "length"
          ? " The output limit was spent on reasoning; raise advisor.maxOutputTokens or lower advisor.thinking."
          : "";
        throw new ProfileCallError(`The advisor returned no answer (stop reason: ${message.stopReason}).${hint}`, "empty", ledger);
      }
      return {
        text,
        message,
        ledger,
        durationMs: Date.now() - started,
        truncated: message.stopReason === "length",
        attempts: attempt,
      };
    }
    throw new ProfileCallError("The advisor request failed after retries.", "error", ledger);
  } finally {
    limit.dispose();
  }
}

function describe(reason: AdvisorErrorReason, cause: unknown, timeoutMs: number): string {
  if (reason === "timeout") return `The advisor timed out after ${Math.round(timeoutMs / 1000)}s.`;
  if (reason === "aborted") return "The advisor request was cancelled.";
  const detail = cause instanceof Error ? cause.message : typeof cause === "string" && cause ? cause : "unknown error";
  if (reason === "context_too_long") return `The advisor prompt exceeded the model context limit: ${detail}`;
  if (reason === "rate_limited") return `The advisor is rate-limited: ${detail}`;
  if (reason === "overloaded") return `The advisor is temporarily overloaded: ${detail}`;
  return `The advisor request failed: ${detail}`;
}
