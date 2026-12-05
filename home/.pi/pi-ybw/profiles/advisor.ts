/**
 * pi-advisor: the user's own model and tools, plus `ask_advisor`, a stateless
 * tool-free consultation of a stronger model. The main model is never changed.
 *
 * Loaded only by the `pi-advisor` launcher with `-e`; plain `pi` never sees it.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { consult, ProfileCallError } from "./core/advisor-runtime.ts";
import { formatThinking, modelKey, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine, type ProfileHost } from "./core/host.ts";
import { clip, renderTranscript } from "./core/transcript.ts";
import { UsageLedger } from "./core/usage.ts";

export const ASK_ADVISOR = "ask_advisor";
export const ADVISOR_SECTION = "pi_advisor_profile";

const SECTION = [
  `You can consult a stronger advisor model with ${ASK_ADVISOR}. Do routine reading, editing, and debugging yourself.`,
  `Call ${ASK_ADVISOR} for a hard design trade-off, when two attempts at a problem have failed, before a risky or hard-to-reverse change, or when the user asks you to consult it.`,
  "The advisor sees a summary of this session but cannot read files or run commands: put the code excerpts (path:line), exact errors, and command output it needs in `context`.",
  `If ${ASK_ADVISOR} fails or is unavailable, say so plainly; never claim you consulted the advisor when you did not.`,
].join("\n");

const ADVISOR_SYSTEM = [
  "You are the advisor to a coding agent. The agent works in a real repository; you only see what it sends you.",
  "Answer the question directly: the decision first, then the reasons, then a concrete plan the agent can carry out alone.",
  "Name files and functions, and say which evidence would change your answer. If the evidence is not enough to decide, say exactly what the agent should read or run to find out, instead of guessing.",
  "Be brief. The agent, not you, runs tools and edits code.",
].join("\n");

type Details = { model?: string; thinking?: string; durationMs?: number; usage?: unknown; blocked?: boolean; error?: string };

function result(text: string, details: Details, extra: { usage?: ReturnType<ProfileHost["settle"]>; isError?: boolean } = {}) {
  return { content: [{ type: "text" as const, text }], details, ...extra };
}

export function buildPrompt(question: string, context: string | undefined, transcript: string, maxChars: number): string {
  return [
    transcript ? `## Session so far\n\n${transcript}` : "",
    context?.trim() ? `## Evidence from the agent\n\n${clip(context, Math.max(2_000, maxChars))}` : "",
    `## Question\n\n${question.trim()}`,
  ].filter(Boolean).join("\n\n");
}

/** Only a user cancel gives the call back; errors and timeouts count, so a failing provider cannot be retried without limit. */
export function refundsAdvisorCall(error: unknown): boolean {
  return error instanceof ProfileCallError && error.reason === "aborted";
}

export default function advisorProfile(pi: ExtensionAPI, options: { agentDir?: string } = {}): void {
  const host = setupProfile(pi, "advisor", {
    agentDir: options.agentDir,
    describe: () => {
      const advisor = host.config.advisor;
      return [
        `Advisor: ${advisor.model ?? "(not set)"}, thinking ${advisor.thinking}`,
        `Calls per turn: ${host.budget.snapshot().advisorCalls}/${advisor.maxCallsPerTurn}`,
      ];
    },
  });
  const config = host.config.advisor;

  pi.on("before_agent_start", (event) => {
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[ADVISOR_SECTION] = SECTION;
  });

  pi.registerTool({
    name: ASK_ADVISOR,
    label: "Ask Advisor",
    description:
      "Ask a stronger advisor model for a decision and a plan. It sees a summary of this session and the evidence you pass, " +
      "but runs no tools: you gather evidence, carry out its plan, and verify the result. " +
      `Limited to ${config.maxCallsPerTurn} calls per user turn.`,
    promptSnippet: "Consult a stronger read-only advisor model on a hard decision, a stuck bug, or a risky change.",
    parameters: Type.Object({
      question: Type.String({ description: "One specific question or decision, with the goal and constraints." }),
      context: Type.Optional(Type.String({ description: "Code excerpts (path:line), exact errors, and command output the advisor needs." })),
    }),
    executionMode: "sequential",
    async execute(_id, params, signal, onUpdate, ctx: ExtensionContext) {
      let role;
      try {
        role = resolveRole(ctx.modelRegistry, "advisor", config.model, config.thinking);
      } catch (error) {
        return result(`Advisor unavailable: ${(error as Error).message}`, { error: (error as Error).message }, { isError: true });
      }
      if (modelKey(ctx.model) === role.ref) {
        return result(
          `The advisor model (${role.ref}) is the model you are already running, so a consultation would add nothing. ` +
            "Decide yourself, and tell the user if you are unsure.",
          { model: role.ref, blocked: true },
        );
      }
      const reserve = host.budget.reserveAdvisor();
      if (!reserve.ok) return result(reserve.reason, { blocked: true });

      const transcript = renderTranscript(ctx.sessionManager.getBranch() as never, config.contextChars, ASK_ADVISOR);
      const prompt = buildPrompt(params.question, params.context, transcript, config.contextChars);
      const details: Details = { model: role.ref, thinking: formatThinking(role) };
      onUpdate?.(result(`Asking ${role.ref}…`, details));
      let ledger = new UsageLedger();
      try {
        const answer = await consult({
          streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
          role, systemPrompt: ADVISOR_SYSTEM, prompt,
          maxOutputTokens: config.maxOutputTokens, timeoutMs: config.timeoutMs, signal,
        });
        ledger = answer.ledger;
        reserve.reservation.commit();
        const usage = host.settle(ledger, "advisor", role.ref);
        const spent = usageLine(ledger);
        return result(
          `Advisor (${role.ref}${spent ? `, ${spent}` : ""}):\n\n${answer.text}`,
          { ...details, durationMs: answer.durationMs, usage: ledger.total() },
          usage ? { usage } : {},
        );
      } catch (error) {
        if (error instanceof ProfileCallError) ledger = error.ledger;
        if (refundsAdvisorCall(error)) reserve.reservation.release();
        else reserve.reservation.commit();
        const usage = host.settle(ledger, "advisor", role.ref);
        const message = error instanceof Error ? error.message : String(error);
        return result(
          `${message} Continue without the advisor, and tell the user it was not consulted.`,
          { ...details, error: message, usage: ledger.total() },
          { isError: true, ...(usage ? { usage } : {}) },
        );
      }
    },
  });
}
