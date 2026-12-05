/**
 * pi-orchestrator: the session model is a read-only coordinator. It reads,
 * plans, and reviews; `delegate_executor` hands implementation to an isolated
 * executor on a cheaper model, then runs trusted verification commands.
 *
 * Loaded only by the `pi-orchestrator` launcher with `-e`; plain `pi` never sees it.
 */
import { relative } from "node:path";
import { createCodingTools, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { resolveCheckCommands, type CheckCommand } from "./core/config.ts";
import { runExecutor, type ExecutorRun } from "./core/executor-runtime.ts";
import { formatThinking, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine } from "./core/host.ts";
import { checkPassed, gitContext, runCheck, type CheckResult } from "./core/verifier.ts";
import { WorkspaceGate, type Overlap } from "./core/workspace-gate.ts";
import { ExecutorRegistry, type ExecutorRecord } from "./core/executor-registry.ts";
import { FleetList } from "./ui/fleet.ts";

export const DELEGATE = "delegate_executor";
export const ORCHESTRATOR_SECTION = "pi_orchestrator_profile";
export const RESULT_MESSAGE = "pi-orchestrator-result";

export interface ExecutionResult {
  status: ExecutorRun["status"] | "failed";
  verificationState: "verified" | "failed" | "not_independently_verified";
  summary: string;
  touchedFiles: string[];
  shellUsed: boolean;
  checks: CheckResult[];
  unknownChecks: string[];
  gitContext?: string;
  unresolvedIssues: string[];
  turns: number;
  durationMs: number;
  /** Other executors that ran at the same time, and what they also wrote. */
  overlap?: Overlap;
}

const EXECUTOR_SYSTEM = [
  "You are an executor working for a coordinator. Carry out the task exactly as specified, in the current workspace, with your tools.",
  "Before changing anything, read the repository instructions (AGENTS.md or CLAUDE.md at the workspace root, if present) and follow them unless the task overrides them.",
  "Stay inside the task's scope. Do not refactor, reformat, or touch unrelated files. Do not commit, push, or delete data unless the task says so.",
  "Run the checks the task names, when you can, and fix what they report.",
  "Finish with a short report: what you changed (files), what you ran and its result, and anything left unresolved. Report failures honestly; the coordinator re-runs verification independently.",
].join("\n");

/** Decide the honest outcome from the executor's run and the independent checks. */
export function classify(run: Pick<ExecutorRun, "status" | "stopReason">, checks: CheckResult[], unknownChecks: string[], overlap?: Overlap):
  Pick<ExecutionResult, "status" | "verificationState" | "unresolvedIssues"> {
  const unresolved: string[] = [];
  if (run.stopReason) unresolved.push(run.stopReason);
  if (overlap?.conflicts.length) {
    unresolved.push(`A concurrent executor also wrote ${overlap.conflicts.join(", ")}; read these files before trusting either result.`);
  }
  for (const id of unknownChecks) unresolved.push(`Unknown check id "${id}" was not run.`);
  const failed = checks.filter((check) => !checkPassed(check));
  for (const check of failed) {
    const why = check.timedOut ? "timed out" : check.cancelled ? "was cancelled" : check.error ? `could not start: ${check.error}`
      : `exited with ${check.exitCode ?? check.signal}`;
    unresolved.push(`Check ${check.id} ${why}.`);
  }
  if (failed.length > 0) return { status: run.status === "completed" ? "failed" : run.status, verificationState: "failed", unresolvedIssues: unresolved };
  const verified = checks.length > 0 && unknownChecks.length === 0;
  return { status: run.status, verificationState: verified ? "verified" : "not_independently_verified", unresolvedIssues: unresolved };
}

export function renderResult(result: ExecutionResult, cwd: string): string {
  const lines = [
    `Status: ${result.status}; verification: ${result.verificationState}`,
    `Turns: ${result.turns}, ${Math.round(result.durationMs / 1000)}s`,
    `Files written by edit/write: ${result.touchedFiles.length ? result.touchedFiles.map((file) => relative(cwd, file) || file).join(", ") : "none"}`,
  ];
  if (result.shellUsed) lines.push("The executor used the shell, so it may have changed files not listed above. Inspect before trusting the list.");
  if (result.overlap?.concurrent) {
    lines.push(`Ran alongside ${result.overlap.concurrent} other executor(s); checks ran after all of them finished, on their combined changes.` +
      (result.overlap.concurrentShell ? " A concurrent executor used the shell." : ""));
  }
  for (const check of result.checks) {
    lines.push("", `Check ${check.id} (${check.argv.join(" ")}): ${checkPassed(check) ? "passed" : "FAILED"} in ${Math.round(check.durationMs / 1000)}s`);
    if (!checkPassed(check) && check.outputTail) lines.push("```", check.outputTail, "```");
  }
  if (result.checks.length === 0) lines.push("No verification ran: the executor's report below is its own claim, not independently verified.");
  if (result.unresolvedIssues.length) lines.push("", "Unresolved:", ...result.unresolvedIssues.map((issue) => `- ${issue}`));
  if (result.gitContext) lines.push("", "git status:", "```", result.gitContext, "```");
  lines.push("", "Executor report:", result.summary);
  return lines.join("\n");
}

/** One line for the fleet list and the result card. */
export function outcomeLine(result: Pick<ExecutionResult, "status" | "verificationState">): string {
  if (result.status === "cancelled") return "stopped";
  if (result.status !== "completed") return result.status.replace(/_/g, " ");
  return result.verificationState === "not_independently_verified" ? "done, unverified" : result.verificationState;
}

export default function orchestratorProfile(pi: ExtensionAPI, options: { agentDir?: string } = {}): void {
  const host = setupProfile(pi, "orchestrator", {
    agentDir: options.agentDir,
    describe: (ctx) => {
      const e = host.config.orchestrator.executor;
      return [
        `Coordinator tools: ${readOnly(ctx).join(", ")}`,
        `Executor: ${e.model ?? "(session model)"}, thinking ${e.thinking}, ≤${e.maxTurns} turns, ${Math.round(e.timeoutMs / 1000)}s, ${e.maxParallel} in parallel`,
        `Checks: ${Object.keys(checkCommands(ctx)).join(", ") || "(none configured)"}`,
      ];
    },
  });
  const config = host.config;
  const allowed = new Set(config.orchestrator.coordinator.allowedTools);
  const gate = new WorkspaceGate(config.orchestrator.executor.maxParallel);
  const registry = new ExecutorRegistry();
  const fleet = new FleetList(registry);
  /** Background runs still in flight; the headless wait and shutdown use them. */
  const background = new Set<Promise<void>>();
  /** Check results are reused until an executor changes the workspace again. */
  let workspaceVersion = 0;
  const checkCache = new Map<string, { version: number; result: CheckResult }>();
  let commandsCache: { cwd: string; trusted: boolean; commands: Record<string, CheckCommand> } | undefined;

  function checkCommands(ctx: ExtensionContext): Record<string, CheckCommand> {
    const trusted = ctx.isProjectTrusted();
    if (commandsCache?.cwd === ctx.cwd && commandsCache.trusted === trusted) return commandsCache.commands;
    const { commands, warnings } = resolveCheckCommands(config, ctx.cwd, trusted);
    for (const warning of warnings) ctx.ui.notify(`pi-orchestrator: ${warning}`, "warning");
    commandsCache = { cwd: ctx.cwd, trusted, commands };
    return commands;
  }

  /** Allowed tools that exist, plus the delegate tool, in registry order. */
  function readOnly(_ctx?: ExtensionContext): string[] {
    const names = pi.getAllTools().map((tool) => tool.name);
    return [...names.filter((name) => allowed.has(name)), DELEGATE];
  }

  function enforceLoadout(): void {
    const next = readOnly();
    const current = pi.getActiveTools();
    // setActiveTools rebuilds the system prompt; only call it on a change.
    if (next.length !== current.length || next.some((name, index) => name !== current[index])) pi.setActiveTools(next);
  }

  pi.on("session_start", (_event, ctx) => {
    enforceLoadout();
    if (ctx.hasUI) fleet.attach(ctx.ui);
  });
  pi.on("session_tree", () => enforceLoadout());
  pi.on("session_shutdown", () => {
    registry.stopAll();
    fleet.dispose();
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Another extension may have re-activated a tool since session start.
    enforceLoadout();
    if (ctx.hasUI) fleet.attach(ctx.ui);
    // Background executors may still be writing; keep their overlap records and checks.
    if (registry.active().length === 0) {
      gate.reset();
      // The user may have edited files since the last prompt.
      checkCache.clear();
    }
    const ids = Object.keys(checkCommands(ctx));
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[ORCHESTRATOR_SECTION] = [
      "You are the coordinator. You read code, plan, delegate, and review; you cannot edit files or run commands yourself.",
      `Delegate each implementation step with ${DELEGATE}: give one self-contained task with the goal, the files, the exact change, and the acceptance criteria. The executor sees none of this conversation.`,
      `Verification runs the available checks; omit \`verify\` to run them all, or name the ids you need. Available ids: ${ids.length ? ids.join(", ") : "none — results will be unverified; say so instead of assuming"}.`,
      "Review each result against the code before you report: read the touched files, and treat a status of not_independently_verified or a shell warning as unproven. Delegate a focused fix if a check fails.",
      `Independent tasks that touch separate files run in parallel: call ${DELEGATE} several times in one message (up to ${config.orchestrator.executor.maxParallel} at once; more are queued). Delegate dependent steps one after another, and give later steps the results of earlier ones.`,
      `Set \`background: true\` only for long work you need not wait for: the call returns at once and the result arrives later as a message. Otherwise the call blocks and returns the result.`,
    ].join("\n");
  });

  // Defense in depth: the loadout hides write tools, but another extension or
  // a codemode script could still reach one.
  pi.on("tool_call", (event) => {
    if (event.toolName === DELEGATE || allowed.has(event.toolName)) return undefined;
    return {
      block: true,
      reason: `pi-orchestrator: the coordinator is read-only, so ${event.toolName} is blocked. Delegate the change with ${DELEGATE}.`,
    };
  });

  // Print and JSON modes end when the coordinator stops: wait for background
  // executors and hand their results to one more turn.
  const pending: Array<{ content: string; details: unknown }> = [];
  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.hasUI || event.outcome !== "completed") return undefined;
    while (background.size > 0) await Promise.all([...background]);
    if (pending.length === 0) return undefined;
    const drafts = pending.splice(0).map((message) => ({ type: "custom_message" as const, customType: RESULT_MESSAGE, display: true, ...message }));
    return { entries: [...event.entries, ...drafts], continue: true };
  });

  pi.registerMessageRenderer<{ id: number; label: string; outcome: string; isError: boolean }>(RESULT_MESSAGE, (message, opts, theme) => {
    const d = message.details;
    const icon = d?.isError ? theme.fg("error", "✗") : theme.fg("success", "✓");
    const head = `${icon} ${theme.fg("dim", `executor #${d?.id ?? "?"}`)} ${theme.bold(d?.label ?? "")} ${theme.fg("muted", d?.outcome ?? "")}`;
    const text = typeof message.content === "string" ? message.content : message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
    return new Text(opts.expanded ? `${head}\n${theme.fg("dim", text)}` : head, 0, 0);
  });

  pi.registerCommand("executors", {
    description: "Open an executor's live conversation: steer it, stop it, or read its result",
    handler: async (_args, ctx) => {
      const records = registry.list();
      if (records.length === 0) {
        ctx.ui.notify("No executors in this session yet.", "info");
        return;
      }
      fleet.attach(ctx.ui);
      const choices = [...records].reverse().map((record) => `#${record.id} ${record.label} — ${record.outcome ?? record.phase}`);
      const choice = await ctx.ui.select("Executors", choices);
      const id = choice ? Number(/^#(\d+)/.exec(choice)?.[1]) : NaN;
      if (Number.isInteger(id)) await fleet.open(id);
    },
  });

  type ToolText = { content: { type: "text"; text: string }[]; details: unknown; isError?: boolean; usage?: Usage };
  const text = (body: string, details: unknown, extra: Record<string, unknown> = {}): ToolText =>
    ({ content: [{ type: "text" as const, text: body }], details, ...extra });

  /** Run one delegation to completion: queue, executor, checks, result. */
  async function runDelegation(
    record: ExecutorRecord, params: { task: string; verify?: string[] }, ctx: ExtensionContext,
    role: ReturnType<typeof resolveRole>, reservation: { commit(ms?: number): void; release(): void },
    progress: (line: string) => void,
  ): Promise<ToolText> {
    const executor = config.orchestrator.executor;
    const signal = record.controller.signal;
    const commands = checkCommands(ctx);
    // No list means "run the checks this workspace declares": the zero-config path.
    const requested = params.verify?.length ? [...new Set(params.verify)] : Object.keys(commands);
    const unknownChecks = requested.filter((id) => !commands[id]);
    const header = `Executor #${record.id} ${role.ref} (${formatThinking(role)})`;
    progress(gate.running >= gate.maxParallel ? `queued behind ${gate.running} running executors…` : "starting…");
    const slot = await gate.executor(signal);
    if (!slot) {
      reservation.release();
      registry.update(record, { phase: "stopped", outcome: "stopped before it started" });
      return text(`${header}: cancelled before it started.`, { cancelled: true });
    }
    const timeoutMs = Math.min(executor.timeoutMs, host.budget.remainingMs);
    const overlapRecord = gate.begin();
    registry.update(record, { phase: "running", startedAt: overlapRecord.startedAt });
    let run: ExecutorRun | undefined;
    try {
      try {
        run = await runExecutor({
          streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
          role, cwd: ctx.cwd, systemPrompt: EXECUTOR_SYSTEM, task: params.task,
          maxTurns: executor.maxTurns, timeoutMs, signal,
          tools: createCodingTools(ctx.cwd),
          onAgent: (agent) => {
            record.agent = agent;
            // Streaming text and tool results change the transcript between progress events.
            agent.subscribe((event) => registry.track(record, event));
          },
          onProgress: (p) => {
            registry.update(record, { turns: p.turns, toolCalls: p.toolCalls, touchedFiles: p.touchedFiles, last: p.last });
            progress(`turn ${p.turns}, ${p.toolCalls} tool calls, ${p.touchedFiles} files written${p.last ? ` — ${p.last}` : ""}`);
          },
        });
      } finally {
        gate.finish(overlapRecord, run?.touchedFiles ?? [], run?.shellUsed ?? true);
        workspaceVersion += 1;
        slot.release();
      }
      const runnable = requested.filter((id) => commands[id]);
      const checks: CheckResult[] = [];
      if (run.status !== "cancelled" && runnable.length > 0) {
        const waiting = gate.running > 0 ? "waiting for other executors before checks…" : undefined;
        registry.update(record, { phase: "checking", note: waiting });
        if (waiting) progress(waiting);
        const quiet = await gate.quiet(signal);
        registry.update(record, { note: undefined });
        if (quiet) {
          try {
            for (const id of runnable) {
              const cached = checkCache.get(id);
              const check = cached?.version === workspaceVersion ? cached.result : await runCheck(id, commands[id]!, {
                cwd: ctx.cwd, timeoutMs: config.verification.defaultTimeoutMs,
                maxOutputChars: config.verification.maxOutputChars, signal,
              });
              if (!check.cancelled) checkCache.set(id, { version: workspaceVersion, result: check });
              checks.push(check);
              progress(`check ${check.id} ${checkPassed(check) ? "passed" : "failed"}`);
              if (check.cancelled) break;
            }
          } finally {
            quiet.release();
          }
        }
      }
      const overlap = gate.overlap(overlapRecord);
      const outcome = classify(run, checks, unknownChecks, overlap);
      if (unknownChecks.length > 0) {
        const known = Object.keys(commands);
        outcome.unresolvedIssues.push(
          `This workspace allows: ${known.length ? known.join(", ") : "no check ids"}. ` +
            `Add argv checks to ${host.configPath}` +
            (ctx.isProjectTrusted() ? ", or to the project's .pi/pi-profiles.json" : "; project .pi/pi-profiles.json checks load only once the project is trusted") +
            ".",
        );
      }
      const result: ExecutionResult = {
        ...outcome,
        summary: run.summary,
        touchedFiles: run.touchedFiles,
        shellUsed: run.shellUsed,
        checks, unknownChecks,
        turns: run.turns,
        durationMs: run.durationMs + checks.reduce((sum, check) => sum + check.durationMs, 0),
        ...(overlap.concurrent ? { overlap } : {}),
      };
      if (config.verification.gitContext === "auto") {
        const status = gitContext(ctx.cwd);
        if (status) result.gitContext = status;
      }
      reservation.commit(run.durationMs);
      const failed = result.status !== "completed" || result.verificationState === "failed";
      registry.update(record, { phase: result.status === "cancelled" ? "stopped" : failed ? "failed" : "done", outcome: outcomeLine(result) });
      const usage = host.settle(run.ledger, "executor", role.ref);
      const spent = usageLine(run.ledger);
      return text(`${header}${spent ? `, ${spent}` : ""}\n${renderResult(result, ctx.cwd)}`,
        { ...result, id: record.id, model: role.ref, usage: run.ledger.total() },
        usage ? { usage } : {});
    } catch (error) {
      if (run) reservation.commit(run.durationMs);
      else reservation.release();
      const usage = run ? host.settle(run.ledger, "executor", role.ref) : undefined;
      const message = error instanceof Error ? error.message : String(error);
      registry.update(record, { phase: "failed", outcome: `error: ${message}` });
      return text(`${header} failed: ${message}`, { error: message }, { isError: true, ...(usage ? { usage } : {}) });
    }
  }

  pi.registerTool({
    name: DELEGATE,
    label: "Delegate to Executor",
    description:
      "Hand one implementation task to an isolated executor agent on a cheaper model. It has read, bash, edit, and write in this " +
      "workspace, starts with no knowledge of this conversation, and returns a report. Named verification checks then run " +
      "independently of the executor, after every concurrent executor has finished. Several calls in one message run in parallel; " +
      "give them disjoint files. With background: true the call returns at once and the result arrives later as a message.",
    promptSnippet: "Delegate an implementation step to an isolated executor and verify it with trusted checks.",
    parameters: Type.Object({
      label: Type.Optional(Type.String({ description: "A few words naming the task, shown while it runs." })),
      task: Type.String({ description: "Self-contained instructions: goal, files, exact change, constraints, and acceptance criteria." }),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Check ids from the configured verification commands, run after the executor." })),
      background: Type.Optional(Type.Boolean({ description: "Return at once; deliver the result as a later message. Default false." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx: ExtensionContext) {
      const executor = config.orchestrator.executor;
      let role;
      try {
        const fallback = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        role = resolveRole(ctx.modelRegistry, "executor", executor.model, executor.thinking, fallback);
      } catch (error) {
        return text(`Executor unavailable: ${(error as Error).message}`, { error: (error as Error).message }, { isError: true });
      }
      const reserve = host.budget.reserveExecutor();
      if (!reserve.ok) return text(reserve.reason, { blocked: true });
      if (ctx.hasUI) fleet.attach(ctx.ui);
      const label = params.label?.trim() || params.task.trim().split("\n")[0]!.slice(0, 60);
      const record = registry.create({ label, task: params.task, model: role.ref, background: params.background === true });

      if (!record.background) {
        // Escape on the coordinator stops this executor; the fleet's x stops it alone.
        const onAbort = () => record.controller.abort();
        signal?.addEventListener("abort", onAbort, { once: true });
        try {
          return await runDelegation(record, params, ctx, role, reserve.reservation,
            (line) => onUpdate?.(text(`Executor #${record.id} ${label}: ${line}`, {})));
        } finally {
          signal?.removeEventListener("abort", onAbort);
        }
      }

      const job = runDelegation(record, params, ctx, role, reserve.reservation, () => {}).then((result) => {
        const body = result.content.map((part) => part.text).join("\n");
        const message = {
          content: `Background executor #${record.id} (${label}) finished.\n${body}`,
          details: { id: record.id, label, outcome: record.outcome ?? record.phase, isError: record.phase !== "done" },
        };
        if (!ctx.hasUI) pending.push(message);
        else pi.sendMessage({ customType: RESULT_MESSAGE, display: true, ...message }, { deliverAs: "followUp", triggerTurn: true });
      }).finally(() => background.delete(job));
      background.add(job);
      return text(
        `Executor #${record.id} (${label}) started in the background. Its result will arrive as a message; do not wait or poll for it.`,
        { id: record.id, background: true },
      );
    },
  });
}
