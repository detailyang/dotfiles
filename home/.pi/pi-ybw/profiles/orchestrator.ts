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
import { checkPassed, gitContext, runChecks, type CheckResult } from "./core/verifier.ts";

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
}

const EXECUTOR_SYSTEM = [
  "You are an executor working for a coordinator. Carry out the task exactly as specified, in the current workspace, with your tools.",
  "Before changing anything, read the repository instructions (AGENTS.md or CLAUDE.md at the workspace root, if present) and follow them unless the task overrides them.",
  "Stay inside the task's scope. Do not refactor, reformat, or touch unrelated files. Do not commit, push, or delete data unless the task says so.",
  "Run the checks the task names, when you can, and fix what they report.",
  "Finish with a short report: what you changed (files), what you ran and its result, and anything left unresolved. Report failures honestly; the coordinator re-runs verification independently.",
].join("\n");

/** Decide the honest outcome from the executor's run and the independent checks. */
export function classify(run: Pick<ExecutorRun, "status" | "stopReason">, checks: CheckResult[], unknownChecks: string[]):
  Pick<ExecutionResult, "status" | "verificationState" | "unresolvedIssues"> {
  const unresolved: string[] = [];
  if (run.stopReason) unresolved.push(run.stopReason);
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
        `Executor: ${e.model ?? "(session model)"}, thinking ${e.thinking}, ≤${e.maxTurns} turns, ${Math.round(e.timeoutMs / 1000)}s`,
        `Checks: ${Object.keys(checkCommands(ctx)).join(", ") || "(none configured)"}`,
      ];
    },
  });
  const config = host.config;
  const allowed = new Set(config.orchestrator.coordinator.allowedTools);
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

  pi.on("session_start", () => enforceLoadout());
  pi.on("session_tree", () => enforceLoadout());

  pi.on("before_agent_start", (event, ctx) => {
    // Another extension may have re-activated a tool since session start.
    enforceLoadout();
    const ids = Object.keys(checkCommands(ctx));
    event.systemPromptOptions.sections ??= {};
    event.systemPromptOptions.sections[ORCHESTRATOR_SECTION] = [
      "You are the coordinator. You read code, plan, delegate, and review; you cannot edit files or run commands yourself.",
      `Delegate each implementation step with ${DELEGATE}: give one self-contained task with the goal, the files, the exact change, and the acceptance criteria. The executor sees none of this conversation.`,
      `Verification runs the available checks; omit \`verify\` to run them all, or name the ids you need. Available ids: ${ids.length ? ids.join(", ") : "none — results will be unverified; say so instead of assuming"}.`,
      "Review each result against the code before you report: read the touched files, and treat a status of not_independently_verified or a shell warning as unproven. Delegate a focused fix if a check fails.",
      "Delegate one step at a time; give later steps the results of earlier ones.",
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
      "independently of the executor. One executor runs at a time.",
    promptSnippet: "Delegate an implementation step to an isolated executor and verify it with trusted checks.",
    parameters: Type.Object({
      task: Type.String({ description: "Self-contained instructions: goal, files, exact change, constraints, and acceptance criteria." }),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Check ids from the configured verification commands, run after the executor." })),
    }),
    executionMode: "sequential",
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

      const timeoutMs = Math.min(executor.timeoutMs, host.budget.remainingMs);
      const header = `Executor ${role.ref} (${formatThinking(role)})`;
      onUpdate?.(text(`${header}: starting…`, {}));
      let run: ExecutorRun | undefined;
      try {
        run = await runExecutor({
          streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
          role, cwd: ctx.cwd, systemPrompt: EXECUTOR_SYSTEM, task: params.task,
          maxTurns: executor.maxTurns, timeoutMs, signal,
          tools: createCodingTools(ctx.cwd),
          onProgress: (p) => onUpdate?.(text(`${header}: turn ${p.turns}, ${p.toolCalls} tool calls, ${p.touchedFiles} files written${p.last ? ` — ${p.last}` : ""}`, {})),
        });
        const runnable = requested.filter((id) => commands[id]);
        const checks = run.status === "cancelled" ? [] : await runChecks(runnable, commands, {
          cwd: ctx.cwd, timeoutMs: config.verification.defaultTimeoutMs, maxOutputChars: config.verification.maxOutputChars, signal,
        }, (check) => onUpdate?.(text(`${header}: check ${check.id} ${checkPassed(check) ? "passed" : "failed"}`, {})));
        const outcome = classify(run, checks, unknownChecks);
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
