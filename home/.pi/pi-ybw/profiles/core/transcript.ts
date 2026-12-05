/**
 * A compact, char-budgeted rendering of the current session branch, so a
 * stateless advisor call can see what the agent has done without the whole
 * context. The first user message (the task) and compaction summaries are
 * pinned; everything else fills newest-first.
 */
import { extractTextContent } from "../../extensions/shared/transcript.ts";

type LooseMessage = {
  role?: string;
  content?: unknown;
  toolName?: string;
  isError?: boolean;
  command?: string;
  output?: string;
  exitCode?: number;
};
export type LooseEntry = { type: string; message?: unknown; summary?: string };

function truncate(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length <= max ? trimmed : `${trimmed.slice(0, max)}… (${trimmed.length - max} more chars)`;
}

/** Keep both ends: compilers and test runners print the failure and summary last. */
export function clip(text: string, max: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= max) return trimmed;
  const head = Math.floor(max / 3);
  return `${trimmed.slice(0, head)}\n… (${trimmed.length - max} chars omitted) …\n${trimmed.slice(-(max - head))}`;
}

function toolCalls(content: unknown): Array<{ name: string; arguments: unknown }> {
  if (!Array.isArray(content)) return [];
  return content.filter((part): part is { type: "toolCall"; name: string; arguments: unknown } =>
    part?.type === "toolCall" && typeof part.name === "string");
}

export function renderTranscript(entries: readonly LooseEntry[], maxChars: number, skipTool?: string): string {
  if (maxChars <= 0) return "";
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
        .map((call) => `→ ${call.name} ${truncate(JSON.stringify(call.arguments ?? {}), 300)}`);
      const parts = [text && truncate(text, 2_000), ...calls].filter(Boolean);
      if (parts.length > 0) blocks.push({ text: `### Agent\n${parts.join("\n")}`, pin: false });
    } else if (message.role === "toolResult" && message.toolName !== skipTool) {
      blocks.push({ text: `← ${message.toolName}${message.isError ? " (error)" : ""}: ${clip(text, 800)}`, pin: false });
    } else if (message.role === "bashExecution" && message.command) {
      blocks.push({ text: `$ ${message.command} (exit ${message.exitCode ?? "?"})\n${clip(message.output ?? "", 800)}`, pin: false });
    }
  }

  const pinnedBudget = Math.min(Math.max(1_800, Math.floor(maxChars * 0.4)), Math.max(0, maxChars - 200));
  const pinned = new Set<number>();
  const head: string[] = [];
  let size = 0;
  blocks.forEach((block, index) => {
    if (!block.pin) return;
    const text = block.text.length <= pinnedBudget ? block.text : `${block.text.slice(0, Math.max(0, pinnedBudget - 1))}…`;
    if (size + text.length > pinnedBudget) return;
    head.push(text);
    pinned.add(index);
    size += text.length + 2;
  });
  const tail: string[] = [];
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    if (pinned.has(index)) continue;
    const block = blocks[index]!;
    if (size + block.text.length > maxChars) break;
    tail.unshift(block.text);
    size += block.text.length + 2;
  }
  const omitted = blocks.length - pinned.size - tail.length;
  return [...head, ...(omitted > 0 ? [`[earlier context omitted: ${omitted} blocks]`] : []), ...tail].join("\n\n");
}
