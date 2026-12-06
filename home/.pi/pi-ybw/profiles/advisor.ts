/**
 * pi-advisor: the user's own model and tools, plus `ask_advisor`, a stateless
 * tool-free consultation of a stronger model. The main model is never changed.
 *
 * Loaded only by the `pi-advisor` launcher with `-e`; plain `pi` never sees it.
 */
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { consult, ProfileCallError } from "./core/advisor-runtime.ts";
import { formatThinking, modelKey, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine, type ProfileHost } from "./core/host.ts";
import { setSnippet, type PromptVars } from "./core/prompts.ts";
import { clip, renderTranscript } from "./core/transcript.ts";
import { UsageLedger } from "./core/usage.ts";
import { ExecutorRegistry, type ExecutorRecord } from "./core/executor-registry.ts";
import type { ExecutorSession } from "./core/executor-runtime.ts";
import { ADVISOR_NAMES, formatMs, stats, type Paint } from "./ui/format.ts";
import { FleetView } from "./ui/fleet.ts";
import { ExecutorViewer } from "./ui/viewer.ts";

export const ASK_ADVISOR = "ask_advisor";
export const ADVISOR_SECTION = "pi_advisor_profile";
export const ADVISOR_NUDGE_MESSAGE = "pi-advisor-nudge";
const EVICT_AFTER_MS = 10 * 60_000;
const EVICT_TICK_MS = 60_000;

type Details = {
  model?: string; thinking?: string; durationMs?: number; usage?: unknown; blocked?: boolean; error?: string;
  /** Set once a consultation ran: the card draws from these. */
  label?: string; phase?: ExecutorRecord["phase"]; stats?: string; answer?: string;
};

/**
 * The tool card, as pi-orchestrator's: nothing while the advisor thinks (the
 * `● Advisor` tree above the editor is its live view), then one line and the
 * answer's first line; expanded, the whole answer.
 */
export function adviceLines(d: Details, expanded: boolean, paint: Paint): string[] {
  if (!d.phase || d.phase === "queued" || d.phase === "running") return [];
  const dot = ` ${paint.fg("dim", "·")} `;
  const statsText = [d.stats, formatMs(d.durationMs ?? 0)].filter(Boolean).map((part) => paint.fg("dim", part!)).join(dot);
  const done = d.phase === "done";
  const icon = done ? paint.fg("success", "✓") : d.phase === "stopped" ? paint.fg("dim", "■") : paint.fg("error", "✗");
  const lines = [`${icon} ${paint.fg("toolTitle", paint.bold("Advisor"))}  ${paint.fg("muted", d.label ?? "")}${dot}${statsText}`];
  if (!done) {
    lines.push(paint.fg(d.phase === "stopped" ? "dim" : "error", `  ⎿  ${d.phase === "stopped" ? "Stopped" : d.error ?? "Failed"}`));
    return lines;
  }
  const answer = (d.answer ?? "").trim().split("\n");
  if (!expanded) {
    const first = answer.find((line) => line.trim()) ?? "";
    lines.push(paint.fg("dim", `  ⎿  ${first.length > 100 ? `${first.slice(0, 99)}…` : first}`));
    return lines;
  }
  for (const line of answer) lines.push(paint.fg("dim", `  ${line}`));
  return lines;
}

/** The consultation as a two-message transcript, so the shared viewer can show it live. */
function consultation(prompt: string): ExecutorSession & { messages: AgentMessage[] } {
  return {
    messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
    subscribe: () => () => {},
    prompt: async () => {},
    steer: async () => undefined,
    abort: async () => {},
    dispose() {},
  };
}

/** The advisor's reply, rewritten in place as it streams so the viewer shows it live. */
type LiveAnswer = { role: "assistant"; content: Array<{ type: "text"; text: string }>; model: string; stopReason: string; errorMessage?: string; timestamp: number };

function liveAnswer(model: string): LiveAnswer {
  return { role: "assistant", content: [{ type: "text", text: "" }], model, stopReason: "stop", timestamp: Date.now() };
}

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

export default function advisorProfile(pi: ExtensionAPI, options: {
  agentDir?: string;
  /** The prompt files; default `<agent dir>/profiles`. */
  promptsDir?: string;
} = {}): void {
  const host = setupProfile(pi, "advisor", {
    agentDir: options.agentDir,
    promptsDir: options.promptsDir,
    roles: ["advisor"],
    vars: (_role, ctx) => promptVars(ctx),
    describe: () => {
      const advisor = host.config.advisor;
      const snap = host.budget.snapshot();
      const sessionLimit = advisor.maxCallsPerSession > 0 ? `, session ${snap.sessionAdvisorCalls}/${advisor.maxCallsPerSession}` : "";
      return [
        `Advisor: ${advisor.model ?? "(not set)"}, thinking ${advisor.thinking}, retries ${advisor.maxRetries}`,
        `Calls per turn: ${snap.advisorCalls}/${advisor.maxCallsPerTurn}${sessionLimit}`,
      ];
    },
  });
  const cfg = () => host.config.advisor;
  const prompts = host.prompts;

  function promptVars(ctx?: ExtensionContext): PromptVars {
    const advisor = cfg();
    return {
      maxCallsPerTurn: advisor.maxCallsPerTurn,
      ...(advisor.model ? { model: advisor.model } : {}),
      ...(ctx ? { workspace: ctx.cwd } : {}),
    };
  }

  /** The tool's text as last registered, to re-register only after an agent.md edit. */
  let toolText: string | undefined;
  function registerAdvisor(ctx?: ExtensionContext): void {
    const fields = prompts.load("advisor", promptVars(ctx)).frontmatter;
    const description = fields.description ?? ASK_ADVISOR;
    const next = JSON.stringify([description, fields.snippet]);
    if (next === toolText) return;
    toolText = next;
    pi.registerTool(advisorTool(description, fields.snippet));
  }
  const registry = new ExecutorRegistry();
  let ui: ExtensionContext["ui"] | undefined;
  let viewerCwd = process.cwd();
  let evictTimer: ReturnType<typeof setInterval> | undefined;
  let consecutiveToolErrors = 0;
  let advisorCalledThisRun = false;
  let nudgeSentThisRun = false;

  const fleet = new FleetView(registry, async (id) => {
    const record = registry.get(id);
    if (!record || !ui) return;
    await ui.custom<void>((tui, theme, keys, done) =>
      new ExecutorViewer(tui, registry, record, theme as Paint, keys as never, viewerCwd, () => done(), ADVISOR_NAMES), {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: "80%" },
    });
  }, ADVISOR_NAMES, () => {
    const advisor = cfg();
    const snap = host.budget.snapshot();
    const session = advisor.maxCallsPerSession > 0 ? ` · session ${snap.sessionAdvisorCalls}/${advisor.maxCallsPerSession}` : "";
    return { badge: `${snap.advisorCalls}/${advisor.maxCallsPerTurn} calls${session}` };
  });

  function startEviction(): void {
    if (evictTimer) return;
    evictTimer = setInterval(() => {
      registry.evictFinished(EVICT_AFTER_MS, Date.now(), (record) => record.id === fleet.state.viewing);
    }, EVICT_TICK_MS);
    evictTimer.unref?.();
  }

  function attach(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    ui = ctx.ui;
    viewerCwd = ctx.cwd;
    fleet.attach(ctx.ui);
  }

  function canNudgeAdvisor(ctx: ExtensionContext): boolean {
    const advisor = cfg();
    if (!advisor.model || advisor.nudgeAfterFailures <= 0) return false;
    try {
      const role = resolveRole(ctx.modelRegistry, "advisor", advisor.model, advisor.thinking);
      return modelKey(ctx.model) !== role.ref;
    } catch {
      return false;
    }
  }

  pi.on("session_start", (_event, ctx) => {
    registerAdvisor(ctx);
    attach(ctx);
    startEviction();
  });
  pi.on("turn_end", () => fleet.onTurn());
  pi.on("tool_execution_end", (event, ctx) => {
    if (event.toolName === ASK_ADVISOR) {
      advisorCalledThisRun = true;
      consecutiveToolErrors = 0;
      return;
    }
    if (event.isError) consecutiveToolErrors += 1;
    else consecutiveToolErrors = 0;

    const threshold = cfg().nudgeAfterFailures;
    if (
      threshold > 0
      && consecutiveToolErrors >= threshold
      && !advisorCalledThisRun
      && !nudgeSentThisRun
      && canNudgeAdvisor(ctx)
      && typeof pi.sendMessage === "function"
    ) {
      nudgeSentThisRun = true;
      try {
        pi.sendMessage({
          customType: ADVISOR_NUDGE_MESSAGE,
          display: false,
          content: `You have hit ${consecutiveToolErrors} consecutive tool failures without consulting the advisor. ` +
            "Consider calling ask_advisor with the exact errors and relevant code excerpts before trying another fix.",
        }, { deliverAs: "steer", triggerTurn: false });
      } catch {
        // Ignore if runtime rejects steering mid-tool.
      }
    }
  });
  pi.on("session_shutdown", () => {
    if (evictTimer) clearInterval(evictTimer);
    evictTimer = undefined;
    registry.dispose();
    fleet.dispose();
  });

  pi.on("before_agent_start", (event, ctx) => {
    consecutiveToolErrors = 0;
    advisorCalledThisRun = false;
    nudgeSentThisRun = false;
    attach(ctx);
    // An edited agent.md takes effect on this turn.
    registerAdvisor(ctx);
    const fields = prompts.load("advisor", promptVars(ctx)).frontmatter;
    const section = fields.section;
    // Pi read the tool snippets before this handler ran; give it this turn's.
    setSnippet(event.systemPromptOptions, ASK_ADVISOR, fields.snippet);
    event.systemPromptOptions.sections ??= {};
    if (section) event.systemPromptOptions.sections[ADVISOR_SECTION] = section;
    else delete event.systemPromptOptions.sections[ADVISOR_SECTION];
  });

  /** Shared consultation runner used by both the `ask_advisor` tool and the `/advisor` command. */
  async function runConsultation(
    questionInput: string,
    contextInput: string | undefined,
    signal: AbortSignal | undefined,
    ctx: ExtensionContext,
    chargeBudget: boolean,
  ) {
    const advisor = cfg();
    let role;
    try {
      role = resolveRole(ctx.modelRegistry, "advisor", advisor.model, advisor.thinking);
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
    const instructions = prompts.require("advisor", promptVars(ctx));
    if ("error" in instructions) return result(`Advisor unavailable: ${instructions.error}`, { error: instructions.error }, { isError: true });
    const reserve = chargeBudget ? host.budget.reserveAdvisor() : undefined;
    if (reserve && !reserve.ok) return result(reserve.reason, { blocked: true });

    const branch = ctx.sessionManager.getBranch() as never;
    let charBudget = advisor.contextChars;
    let transcript = renderTranscript(branch, charBudget, { skipPendingTool: ASK_ADVISOR });
    let prompt = buildPrompt(questionInput, contextInput, transcript, charBudget);
    const question = questionInput.trim();
    const label = question.split("\n")[0]!.length > 60 ? `${question.split("\n")[0]!.slice(0, 59)}…` : question.split("\n")[0]!;
    attach(ctx);
    const record = registry.create({ label, task: prompt, model: role.ref, thinking: formatThinking(role), background: false, maxTurns: 1 });
    const session = consultation(prompt);
    const reply = liveAnswer(role.ref);
    session.messages.push(reply as never);
    record.session = session;
    registry.update(record, { phase: "running", startedAt: Date.now() });
    // Escape on the main session and `x x` in the viewer both stop it.
    const onAbort = () => record.controller.abort();
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const details: Details = { model: role.ref, thinking: formatThinking(role), label };
    const finish = (phase: ExecutorRecord["phase"], ledger: UsageLedger, extra: Partial<Details>): Details => {
      record.tokens = ledger.total().totalTokens;
      registry.update(record, { phase, turns: 1, note: undefined });
      return { ...details, ...extra, phase, stats: stats(record, Date.now(), false), durationMs: (record.endedAt ?? Date.now()) - (record.startedAt ?? 0), usage: ledger.total() };
    };
    const totalLedger = new UsageLedger();
    const mergeLedger = (other: UsageLedger) => {
      for (const entry of other.entries()) totalLedger.add({ provider: entry.provider, model: entry.model, usage: entry.usage });
    };
    try {
      let answer;
      try {
        answer = await consult({
          streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
          role, systemPrompt: instructions.body, prompt,
          maxOutputTokens: advisor.maxOutputTokens, timeoutMs: advisor.timeoutMs,
          maxRetries: advisor.maxRetries, signal: record.controller.signal,
          onStatus: (note) => registry.update(record, { note }),
          onText: (text) => {
            record.responseText = text;
            reply.content = [{ type: "text", text }];
            registry.changed();
          },
        });
      } catch (firstError) {
        // Auto-shrink context once if the advisor hit its context window.
        if (firstError instanceof ProfileCallError && firstError.reason === "context_too_long" && charBudget >= 4_000 && !record.controller.signal.aborted) {
          mergeLedger(firstError.ledger);
          charBudget = Math.floor(charBudget / 2);
          transcript = renderTranscript(branch, charBudget, { skipPendingTool: ASK_ADVISOR });
          prompt = buildPrompt(questionInput, contextInput, transcript, charBudget);
          registry.update(record, { note: "prompt too long; retrying with compact context…" });
          answer = await consult({
            streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
            role, systemPrompt: instructions.body, prompt,
            maxOutputTokens: advisor.maxOutputTokens, timeoutMs: advisor.timeoutMs,
            maxRetries: 0, signal: record.controller.signal,
            onText: (text) => {
              record.responseText = text;
              reply.content = [{ type: "text", text }];
              registry.changed();
            },
          });
        } else {
          throw firstError;
        }
      }
      mergeLedger(answer.ledger);
      if (reserve?.ok) reserve.reservation.commit();
      const bodyText = answer.truncated
        ? `${answer.text}\n\n[Note: Advisor output hit maxOutputTokens and may be truncated; ask a focused follow-up if anything is missing.]`
        : answer.text;
      reply.content = [{ type: "text", text: bodyText }];
      const usage = host.settle(totalLedger, "advisor", role.ref);
      const spent = usageLine(totalLedger);
      return result(
        `Advisor (${role.ref}${spent ? `, ${spent}` : ""}):\n\n${bodyText}`,
        finish("done", totalLedger, { answer: bodyText }),
        usage ? { usage } : {},
      );
    } catch (error) {
      if (error instanceof ProfileCallError) mergeLedger(error.ledger);
      const cancelled = refundsAdvisorCall(error);
      if (reserve?.ok) {
        if (cancelled) reserve.reservation.release();
        else reserve.reservation.commit();
      }
      const usage = host.settle(totalLedger, "advisor", role.ref);
      const message = error instanceof Error ? error.message : String(error);
      reply.stopReason = cancelled ? "aborted" : "error";
      reply.errorMessage = message;
      return result(
        `${message} Continue without the advisor, and tell the user it was not consulted.`,
        finish(cancelled ? "stopped" : "failed", totalLedger, { error: message }),
        { isError: true, ...(usage ? { usage } : {}) },
      );
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
  }

  pi.registerCommand("advisor", {
    description: "Consult the advisor model directly with a question: /advisor <question>",
    handler: async (args, ctx) => {
      const question = args.trim();
      if (!question) {
        ctx.ui.notify("Usage: /advisor <question>", "info");
        return;
      }
      const res = await runConsultation(question, undefined, undefined, ctx, false);
      const body = res.content[0]?.type === "text" ? res.content[0].text : "";
      ctx.ui.notify(body, res.isError ? "warning" : "info");
    },
  });

  const advisorTool = (description: string, snippet: string | undefined) => defineTool({
    name: ASK_ADVISOR,
    label: "Ask Advisor",
    description,
    ...(snippet ? { promptSnippet: snippet } : {}),
    parameters: Type.Object({
      question: Type.String({ description: "One specific question or decision, with the goal and constraints." }),
      context: Type.Optional(Type.String({ description: "Code excerpts (path:line), exact errors, and command output the advisor needs." })),
    }),
    executionMode: "sequential",
    // The tool draws its own frame, so the card takes no rows while the advisor thinks.
    renderShell: "self",

    renderCall() {
      return new Container();
    },

    renderResult(result, { expanded }, theme) {
      const d = result.details as Details | undefined;
      const body = result.content[0]?.type === "text" ? result.content[0].text : "";
      // Refusals and errors before a consultation have no record to draw.
      if (!d?.phase) return new Text(theme.fg(result.isError ? "error" : "dim", body), 0, 0);
      const box = new Container();
      for (const line of adviceLines(d, expanded, theme as unknown as Paint)) box.addChild(new Text(line, 0, 0));
      return box;
    },

    async execute(_id, params, signal, _onUpdate, ctx: ExtensionContext) {
      advisorCalledThisRun = true;
      consecutiveToolErrors = 0;
      return runConsultation(params.question, params.context, signal, ctx, true);
    },
  });

  registerAdvisor();
}
