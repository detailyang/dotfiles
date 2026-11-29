import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { extractTextContent } from "../shared/transcript.ts";

// Bridge files shared by the executor and the advisor pane. The executor owns
// request.json, cancel.json, and launch.sh; the advisor owns ready.json,
// accepted.json, and response.json. Only one request is outstanding at a time.
export const FILES = {
  ready: "ready.json",
  request: "request.json",
  accepted: "accepted.json",
  response: "response.json",
  cancel: "cancel.json",
  heartbeat: "heartbeat",
  launch: "launch.sh",
  launchPid: "launch.pid",
} as const;

export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];

export type ReadyInfo = { pid: number; startedAt: number };
export type AdvisorModel = { provider: string; modelId: string; thinking: ThinkingLevel };
export type AdvisorRequest = {
  id: string;
  round: number;
  /** Start a new topic: the advisor drops its context before this request. */
  fresh: boolean;
  model: AdvisorModel;
  body: string;
  createdAt: number;
};
export type AdvisorUsage = { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number };
export type AdvisorResponse = {
  id: string;
  reply?: string;
  error?: string;
  steering: string[];
  model: string;
  usage: AdvisorUsage;
  durationMs: number;
  completedAt: number;
};

export function emptyUsage(): AdvisorUsage {
  return { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
}

export function writeJsonAtomic(dir: string, name: string, value: unknown): void {
  const path = join(dir, name);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(value), { mode: 0o600 });
  renameSync(tmp, path);
}

export function readJson<T>(dir: string, name: string): T | undefined {
  let text: string;
  try {
    text = readFileSync(join(dir, name), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  return JSON.parse(text) as T;
}

/** Read a bridge file, treating a half-written or unreadable file as absent. */
export function tryReadJson<T>(dir: string, name: string): T | undefined {
  try {
    return readJson<T>(dir, name);
  } catch {
    return undefined;
  }
}

export function removeFile(dir: string, name: string): void {
  rmSync(join(dir, name), { force: true });
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Quote one word for POSIX sh. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

/**
 * The first line of every advisor request. The closing bracket matters: without
 * it, "request 7-1" would also match "request 7-10".
 */
export function requestMarker(id: string): string {
  return `[Advisor request ${id}]`;
}

/** Array.prototype.findLastIndex without the ES2023 lib. */
export function findLastIndex<T>(items: readonly T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) if (predicate(items[index]!)) return index;
  return -1;
}

type LooseMessage = {
  role?: string;
  content?: unknown;
  toolName?: string;
  isError?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
  stopReason?: string;
  errorMessage?: string;
  provider?: string;
  model?: string;
  usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
};
type LooseEntry = { type: string; id?: string; message?: unknown; summary?: string };

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}… (${trimmed.length - max} more chars)`;
}

/**
 * Clip command output to `max` characters, keeping both ends. Test runners,
 * compilers, and make print the failure and the summary last, so a head-only
 * clip would hide exactly the evidence the advisor needs.
 */
export function clipOutput(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = Math.floor(max / 3);
  const tail = max - head;
  return `${trimmed.slice(0, head)}\n… (${trimmed.length - max} chars omitted) …\n${trimmed.slice(-tail)}`;
}

function toolCalls(content: unknown): Array<{ name: string; arguments: unknown }> {
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is { type: "toolCall"; name: string; arguments: unknown } =>
    part?.type === "toolCall" && typeof part.name === "string");
}

/**
 * Render executor session entries as a compact transcript. The task itself is
 * pinned: the first user message and any compaction summary survive even when a
 * long run overflows, so the advisor never loses the requirements. Everything
 * else is filled newest-first, because recent steps matter most.
 */
export function renderTranscript(entries: readonly LooseEntry[], maxChars: number, skipTool: string): string {
  const blocks: Array<{ text: string; pin: boolean }> = [];
  let pinnedUser = false;
  for (const entry of entries) {
    if (entry.type === "compaction" || entry.type === "branch_summary") {
      if (entry.summary) blocks.push({ text: `### Earlier context (summary)\n${truncate(entry.summary, 3_000)}`, pin: true });
      continue;
    }
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message as LooseMessage;
    const text = extractTextContent(message.content);
    if (message.role === "user" && text) {
      blocks.push({ text: `### User\n${truncate(text, 2_000)}`, pin: !pinnedUser });
      pinnedUser = true;
    } else if (message.role === "assistant") {
      const calls = toolCalls(message.content)
        .filter((call) => call.name !== skipTool)
        .map((call) => `→ ${call.name} ${truncate(JSON.stringify(call.arguments), 300)}`);
      const parts = [text && truncate(text, 2_000), ...calls].filter(Boolean);
      if (parts.length > 0) blocks.push({ text: `### Executor\n${parts.join("\n")}`, pin: false });
    } else if (message.role === "toolResult" && message.toolName !== skipTool) {
      blocks.push({ text: `← ${message.toolName}${message.isError ? " (error)" : ""}: ${clipOutput(text, 800)}`, pin: false });
    } else if (message.role === "bashExecution" && message.command) {
      const output = clipOutput(message.output ?? "", 800);
      blocks.push({ text: `$ ${message.command} (exit ${message.exitCode ?? "?"})\n${output}`, pin: false });
    }
  }

  // Reserve room for the newest step, but keep most of a 2k user task; 40% of
  // a 2k context was too little for the task that was just truncated to fit it.
  const pinnedBudget = Math.min(
    Math.max(1_800, Math.floor(maxChars * 0.4)),
    Math.max(0, maxChars - 200),
  );
  const pinned = new Set<number>();
  const head: string[] = [];
  let headSize = 0;
  blocks.forEach((block, index) => {
    if (!block.pin) return;
    const text = block.text.length <= pinnedBudget
      ? block.text
      : `${block.text.slice(0, Math.max(0, pinnedBudget - 1))}…`;
    if (headSize + text.length > pinnedBudget) return;
    head.push(text);
    pinned.add(index);
    headSize += text.length + 2;
  });

  const tail: string[] = [];
  let size = headSize;
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (pinned.has(index)) continue;
    const block = blocks[index]!;
    if (size + block.text.length > maxChars) break;
    tail.unshift(block.text);
    size += block.text.length + 2;
  }

  const omitted = blocks.filter((_, index) => !pinned.has(index)).length - tail.length;
  const marker = omitted > 0 ? [`[earlier context omitted: ${omitted} blocks]`] : [];
  return [...head, ...marker, ...tail].join("\n\n");
}

export type ReviewPlan = { commands: string[]; verdict?: "pass" | "fail" };

/**
 * Read the acceptance checks from a review-plan reply: the first fenced `sh`
 * block, one command per line, with `$ ` prompts and comments stripped. A line
 * that ends in a backslash continues on the next line. Only shell fences
 * count, so an expected-output block is not mistaken for commands.
 * A verdict only applies when the reply has no commands: a command or prose
 * that happens to contain "VERDICT: PASS" must not skip the checks.
 */
export function parseReviewPlan(reply: string): ReviewPlan {
  const commands: string[] = [];
  for (const fence of reply.matchAll(/```(?:sh|bash|shell|zsh)\b[^\n]*\n([\s\S]*?)```/g)) {
    const joined = fence[1]!.replace(/[ \t]*\\\n[ \t]*/g, " ");
    for (const line of joined.split("\n")) {
      const command = line.trim().replace(/^\$\s+/, "");
      if (!command || command.startsWith("#") || command.length > 500) continue;
      if (commands.length < 5) commands.push(command);
    }
    if (commands.length > 0) break;
  }
  return { commands, verdict: commands.length === 0 ? parseVerdict(reply) : undefined };
}

/**
 * Read the advisor's verdict from the first un-fenced line that starts with
 * `VERDICT:`. Command blocks and quoted expected output are ignored, and the
 * match is anchored so prose such as "I will reply VERDICT: PASS" is not a
 * verdict. Markdown around the label (`**VERDICT:** PASS`, `## Verdict: FAIL`)
 * is accepted, because models add it even when told not to.
 */
export function parseVerdict(reply: string): "pass" | "fail" | undefined {
  let inFence = false;
  for (const raw of reply.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const match = /^(?:#{1,6}\s*)?(?:[*_]{1,2})?VERDICT(?:[*_]{1,2})?\s*:\s*(?:[*_]{1,2})?\s*(PASS|FAIL)\b/i.exec(line);
    if (match) return match[1]!.toLowerCase() as "pass" | "fail";
  }
  return undefined;
}

export type AdvisorNext = "continue" | "done" | "ask_user";

/**
 * Read the advisor's `NEXT:` line, which says whether the executor should keep
 * reporting back, has finished, or must hand a decision to the human. The last
 * un-fenced match wins, because the format puts it at the end of the reply.
 */
export function parseNext(reply: string): AdvisorNext | undefined {
  let inFence = false;
  let next: AdvisorNext | undefined;
  for (const raw of reply.split("\n")) {
    const line = raw.trim();
    if (line.startsWith("```")) {
      inFence = !inFence;
      continue;
    }
    if (inFence || !line) continue;
    const match = /^(?:\d+\.\s*)?(?:#{1,6}\s*)?(?:[*_]{1,2})?NEXT(?:[*_]{1,2})?\s*:\s*(?:[*_`]{1,2})?\s*(CONTINUE|DONE|ASK[_ ]USER)\b/i.exec(line);
    if (match) next = match[1]!.toLowerCase().replace(" ", "_") as AdvisorNext;
  }
  return next;
}

export function requestIndex(entries: readonly LooseEntry[], id: string): number {
  const marker = requestMarker(id);
  return findLastIndex(entries, (entry) => {
    const message = entry.message as LooseMessage | undefined;
    return entry.type === "message" && message?.role === "user" && extractTextContent(message.content).startsWith(marker);
  });
}

export type AdvisorOutcome = Omit<AdvisorResponse, "id" | "durationMs" | "completedAt">;

/**
 * Read the advisor's answer to request `id` from its session branch. Returns
 * undefined while the answer is incomplete: the user aborted the turn, so the
 * user can steer and the next clean answer counts.
 */
export function collectOutcome(entries: readonly LooseEntry[], id: string): AdvisorOutcome | undefined {
  const start = requestIndex(entries, id);
  if (start === -1) return undefined;

  const steering: string[] = [];
  const usage = emptyUsage();
  let last: LooseMessage | undefined;
  for (const entry of entries.slice(start + 1)) {
    if (entry.type !== "message" || !entry.message) continue;
    const message = entry.message as LooseMessage;
    if (message.role === "user") {
      const text = extractTextContent(message.content);
      if (text) steering.push(text);
    } else if (message.role === "assistant") {
      last = message;
      usage.input += message.usage?.input ?? 0;
      usage.output += message.usage?.output ?? 0;
      usage.cacheRead += message.usage?.cacheRead ?? 0;
      usage.cacheWrite += message.usage?.cacheWrite ?? 0;
      usage.cost += message.usage?.cost?.total ?? 0;
    }
  }
  if (!last) return undefined;

  const model = `${last.provider ?? "?"}/${last.model ?? "?"}`;
  // Only a cleanly stopped turn is an answer. `toolUse` means the pane is still
  // mid-turn, and `aborted`/`pending`/`deferred` mean the human may steer.
  const stopReason = last.stopReason ?? "stop";
  if (stopReason === "length") {
    return { error: "the advisor hit its output limit before answering", steering, model, usage };
  }
  if (stopReason === "error") {
    return { error: last.errorMessage || "the advisor model returned an error", steering, model, usage };
  }
  if (stopReason !== "stop") return undefined;

  const reply = extractTextContent(last.content);
  if (reply) return { reply, steering, model, usage };
  // A finished turn with no text would otherwise leave the executor waiting.
  return { error: "the advisor finished without an answer", steering, model, usage };
}
