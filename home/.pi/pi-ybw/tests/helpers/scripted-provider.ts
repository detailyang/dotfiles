/**
 * A Pi extension that registers an offline provider, `scripted`, for host
 * contract tests that run the real `pi` binary. Each model answers from a
 * script so the test controls every turn without a network.
 *
 * Models:
 * - scripted/main: the session model. Its first reply calls the tool named in
 *   PI_SCRIPTED_TOOL with PI_SCRIPTED_ARGS (JSON), then it echoes the tool
 *   result. PI_SCRIPTED_CALLS (a JSON array of {tool, args}) sends several
 *   calls in one message instead. Without either it replies
 *   "main:<tools>|<sections>".
 * - scripted/strong: the advisor. It replies "advice:" + the question line.
 * - scripted/cheap: the executor. It writes PI_SCRIPTED_FILE, runs `true` in
 *   bash, then reports done.
 *
 * PI_SCRIPTED_DELAY_MS delays every scripted/cheap and scripted/strong reply,
 * for interactive checks that need executors or the advisor to stay running.
 *
 * Every request is appended as JSON to PI_SCRIPTED_LOG for assertions: the
 * system text, its sections, and each tool's description included.
 */
import { appendFileSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  createAssistantMessageEventStream, getCurrentSystemMessage, getCurrentTools,
  type AssistantMessage, type Model, type Api,
} from "@earendil-works/pi-ai";

const USAGE = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

function text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => (part?.type === "text" ? part.text : "")).join("");
}

export default function scriptedProvider(pi: ExtensionAPI): void {
  const model = (id: string, reasoning = false) => ({
    id, name: id, reasoning, input: ["text" as const], contextWindow: 100_000, maxTokens: 8_000,
    cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
  });
  pi.registerProvider("scripted", {
    baseUrl: "http://scripted.invalid",
    apiKey: "scripted",
    api: "scripted-api" as Api,
    models: [model("main"), model("strong", true), model("cheap")],
    streamSimple(target: Model<Api>, context, options) {
      const messages = context.messages as unknown as Array<{ role: string; content: unknown; toolName?: string }>;
      const system = getCurrentSystemMessage(context.messages as never);
      const tools = getCurrentTools(context.messages as never).map((tool) => tool.name);
      const sections = Object.keys((system as { sections?: Record<string, string> } | undefined)?.sections ?? {});
      const log = process.env.PI_SCRIPTED_LOG;
      if (log) {
        appendFileSync(log, `${JSON.stringify({
          model: target.id, tools, sections, reasoning: options?.reasoning ?? null,
          system: text((system as { content?: unknown } | undefined)?.content),
          sectionText: (system as { sections?: Record<string, string> } | undefined)?.sections ?? {},
          descriptions: Object.fromEntries(getCurrentTools(context.messages as never).map((tool) => [tool.name, tool.description])),
          last: text(messages.at(-1)?.content).slice(0, 4_000), roles: messages.map((m) => m.role),
        })}\n`);
      }
      const nonSystem = messages.filter((message) => message.role !== "system");
      // The main model scripts each prompt afresh: a continued session (`-c`)
      // must not count the tool results of earlier prompts. Only the first
      // user message of the current run counts as the prompt (the CLI's `-p`
      // text); later ones, such as delivered background results, do not.
      // Executors and a resumed executor count their whole conversation.
      const prompt = process.env.PI_SCRIPTED_PROMPT;
      const start = prompt ? nonSystem.map((message) => (message.role === "user" ? text(message.content) : "")).lastIndexOf(prompt) : -1;
      const scope = target.id === "main" && start >= 0 ? nonSystem.slice(start) : nonSystem;
      const toolResults = scope.filter((message) => message.role === "toolResult");
      const content: AssistantMessage["content"] = [];
      let stopReason: AssistantMessage["stopReason"] = "stop";
      const call = (name: string, args: Record<string, string>) => {
        content.push({ type: "toolCall", id: `call_${toolResults.length + 1}`, name, arguments: { ...args } });
        stopReason = "toolUse";
      };
      if (target.id === "strong") {
        const question = /## Question\s+([\s\S]*)$/.exec(text(nonSystem.at(-1)?.content))?.[1]?.trim() ?? "";
        content.push({ type: "text", text: `advice:${question}` });
      } else if (target.id === "cheap") {
        if (toolResults.length === 0) call("write", { path: process.env.PI_SCRIPTED_FILE ?? "out.txt", content: "made by executor\n" });
        else if (toolResults.length === 1) call("bash", { command: "true" });
        else content.push({ type: "text", text: "done: wrote the file and ran true" });
      } else {
        const tool = process.env.PI_SCRIPTED_TOOL;
        const calls = process.env.PI_SCRIPTED_CALLS;
        if (calls && toolResults.length === 0) {
          for (const entry of JSON.parse(calls) as Array<{ tool: string; args: Record<string, string> }>) {
            content.push({ type: "toolCall", id: `call_${content.length + 1}`, name: entry.tool, arguments: { ...entry.args } });
          }
          stopReason = "toolUse";
        } else if (calls) content.push({ type: "text", text: `main saw: ${toolResults.map((result) => text(result.content)).join("\n---\n")}` });
        else if (tool && toolResults.length === 0) call(tool, JSON.parse(process.env.PI_SCRIPTED_ARGS ?? "{}"));
        else if (tool) content.push({ type: "text", text: `main saw: ${text(toolResults.at(-1)?.content)}` });
        else content.push({ type: "text", text: `main:${tools.join(",")}|${sections.join(",")}` });
      }
      const message: AssistantMessage = {
        role: "assistant", content, api: target.api, provider: target.provider, model: target.id,
        usage: USAGE, stopReason, timestamp: Date.now(),
      };
      const stream = createAssistantMessageEventStream();
      const delay = target.id === "cheap" || target.id === "strong" ? Number(process.env.PI_SCRIPTED_DELAY_MS ?? 0) : 0;
      const schedule = (fn: () => void) => (delay > 0 ? setTimeout(fn, delay) : queueMicrotask(fn));
      schedule(() => {
        stream.push({ type: "start", partial: message });
        stream.push({ type: "done", reason: stopReason as "stop", message });
        stream.end(message);
      });
      return stream;
    },
  });
}
