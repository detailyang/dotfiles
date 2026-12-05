/**
 * pi-orchestrator: the session model is a read-only coordinator. It reads,
 * plans, and reviews; `delegate_executor` hands implementation to an isolated
 * executor on a cheaper model, then runs trusted verification commands.
 *
 * Loaded only by the `pi-orchestrator` launcher with `-e`; plain `pi` never sees it.
 */
import { relative } from "node:path";
import { createCodingTools, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { resolveCheckCommands, type CheckCommand } from "./core/config.ts";
import { runExecutor, type ExecutorRun } from "./core/executor-runtime.ts";
import { formatThinking, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine } from "./core/host.ts";
import { checkPassed, gitContext, runCheck, type CheckResult } from "./core/verifier.ts";
import { WorkspaceGate, type Overlap } from "./core/workspace-gate.ts";

export const DELEGATE = "delegate_executor";
export const ORCHESTRATOR_SECTION = "pi_orchestrator_profile";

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
  /** Live executors for the widget, keyed by run id. */
  const live = new Map<number, { label: string; line: string; started: number }>();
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

  function showLive(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    if (live.size === 0 && gate.queued === 0) {
      ctx.ui.setWidget(DELEGATE, undefined);
      return;
    }
    const now = Date.now();
    const lines = [...live.entries()].map(([id, run]) =>
      `#${id} ${run.label} · ${Math.round((now - run.started) / 1000)}s · ${run.line}`);
    if (gate.queued > 0) lines.push(`${gate.queued} queued`);
    ctx.ui.setWidget(DELEGATE, lines);
  }

  pi.on("session_start", () => enforceLoadout());
  pi.on("session_tree", () => enforceLoadout());

  pi.on("before_agent_start", (event, ctx) => {
    // Another extension may have re-activated a tool since session start.
    enforceLoadout();
    gate.reset();
    // The user may have edited files since the last prompt.
    checkCache.clear();
    const ids = Object.keys(checkCommands(ctx));
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[ORCHESTRATOR_SECTION] = [
      "You are the coordinator. You read code, plan, delegate, and review; you cannot edit files or run commands yourself.",
      `Delegate each implementation step with ${DELEGATE}: give one self-contained task with the goal, the files, the exact change, and the acceptance criteria. The executor sees none of this conversation.`,
      `Verification runs the available checks; omit \`verify\` to run them all, or name the ids you need. Available ids: ${ids.length ? ids.join(", ") : "none — results will be unverified; say so instead of assuming"}.`,
      "Review each result against the code before you report: read the touched files, and treat a status of not_independently_verified or a shell warning as unproven. Delegate a focused fix if a check fails.",
      `Independent tasks that touch separate files run in parallel: call ${DELEGATE} several times in one message (up to ${config.orchestrator.executor.maxParallel} at once; more are queued). Delegate dependent steps one after another, and give later steps the results of earlier ones.`,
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

  pi.registerTool({
    name: DELEGATE,
    label: "Delegate to Executor",
    description:
      "Hand one implementation task to an isolated executor agent on a cheaper model. It has read, bash, edit, and write in this " +
      "workspace, starts with no knowledge of this conversation, and returns a report. Named verification checks then run " +
      "independently of the executor, after every concurrent executor has finished. Several calls in one message run in parallel; " +
      "give them disjoint files.",
    promptSnippet: "Delegate an implementation step to an isolated executor and verify it with trusted checks.",
    parameters: Type.Object({
      label: Type.Optional(Type.String({ description: "A few words naming the task, shown while it runs." })),
      task: Type.String({ description: "Self-contained instructions: goal, files, exact change, constraints, and acceptance criteria." }),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Check ids from the configured verification commands, run after the executor." })),
    }),
    async execute(_id, params, signal, onUpdate, ctx: ExtensionContext) {
      const text = (body: string, details: unknown, extra: Record<string, unknown> = {}) =>
        ({ content: [{ type: "text" as const, text: body }], details, ...extra });
      const executor = config.orchestrator.executor;
      let role;
      try {
        const fallback = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        role = resolveRole(ctx.modelRegistry, "executor", executor.model, executor.thinking, fallback);
      } catch (error) {
        return text(`Executor unavailable: ${(error as Error).message}`, { error: (error as Error).message }, { isError: true });
      }
      const commands = checkCommands(ctx);
      // No list means "run the checks this workspace declares": the zero-config path.
      const requested = params.verify?.length ? [...new Set(params.verify)] : Object.keys(commands);
      const unknownChecks = requested.filter((id) => !commands[id]);
      const reserve = host.budget.reserveExecutor();
      if (!reserve.ok) return text(reserve.reason, { blocked: true });

      const header = `Executor ${role.ref} (${formatThinking(role)})`;
      const label = params.label?.trim() || params.task.trim().split("\n")[0]!.slice(0, 60);
      onUpdate?.(text(`${header}: ${gate.running >= gate.maxParallel ? `queued behind ${gate.running} running executors…` : "starting…"}`, {}));
      const slot = await gate.executor(signal);
      showLive(ctx);
      if (!slot) {
        reserve.reservation.release();
        return text(`${header}: cancelled before it started.`, { cancelled: true });
      }
      const timeoutMs = Math.min(executor.timeoutMs, host.budget.remainingMs);
      const record = gate.begin();
      live.set(record.id, { label, line: "starting…", started: record.startedAt });
      showLive(ctx);
      let run: ExecutorRun | undefined;
      try {
        try {
          run = await runExecutor({
            streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
            role, cwd: ctx.cwd, systemPrompt: EXECUTOR_SYSTEM, task: params.task,
            maxTurns: executor.maxTurns, timeoutMs, signal,
            tools: createCodingTools(ctx.cwd),
            onProgress: (p) => {
              const line = `turn ${p.turns}, ${p.toolCalls} tool calls, ${p.touchedFiles} files written${p.last ? ` — ${p.last}` : ""}`;
              live.set(record.id, { label, line, started: record.startedAt });
              showLive(ctx);
              onUpdate?.(text(`${header}: ${line}`, {}));
            },
          });
        } finally {
          gate.finish(record, run?.touchedFiles ?? [], run?.shellUsed ?? true);
          workspaceVersion += 1;
          live.delete(record.id);
          slot.release();
          showLive(ctx);
        }
        const runnable = requested.filter((id) => commands[id]);
        const checks: CheckResult[] = [];
        if (run.status !== "cancelled" && runnable.length > 0) {
          if (gate.running > 0) onUpdate?.(text(`${header}: waiting for ${gate.running} concurrent executor(s) before checks…`, {}));
          const quiet = await gate.quiet(signal);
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
                onUpdate?.(text(`${header}: check ${check.id} ${checkPassed(check) ? "passed" : "failed"}`, {}));
                if (check.cancelled) break;
              }
            } finally {
              quiet.release();
            }
          }
        }
        const overlap = gate.overlap(record);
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
        reserve.reservation.commit(run.durationMs);
        const usage = host.settle(run.ledger, "executor", role.ref);
        const spent = usageLine(run.ledger);
        return text(`${header}${spent ? `, ${spent}` : ""}\n${renderResult(result, ctx.cwd)}`,
          { ...result, model: role.ref, usage: run.ledger.total() },
          usage ? { usage } : {});
      } catch (error) {
        if (run) reserve.reservation.commit(run.durationMs);
        else reserve.reservation.release();
        const usage = run ? host.settle(run.ledger, "executor", role.ref) : undefined;
        const message = error instanceof Error ? error.message : String(error);
        return text(`${header} failed: ${message}`, { error: message }, { isError: true, ...(usage ? { usage } : {}) });
      }
    },
  });
}
