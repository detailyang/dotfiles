/**
 * pi-orchestrator: the session model is a read-only coordinator. It reads,
 * plans, and reviews; `delegate_executor` hands implementation to an isolated
 * executor on a cheaper model, then runs trusted verification commands.
 *
 * Loaded only by the `pi-orchestrator` launcher with `-e`; plain `pi` never sees it.
 */
import { existsSync } from "node:fs";
import { relative } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { resolveCheckCommands, type CheckCommand } from "./core/config.ts";
import { runSessionExecutor, type ExecutorRun, type SessionFactory } from "./core/executor-runtime.ts";
import { piSessionFactory, savedConversation } from "./core/executor-session.ts";
import {
  cap, findRecordEntry, readRecordEntries, RECORD_ENTRY_TYPE, REPORT_CAP, TASK_CAP, type ExecutorRecordEntry,
} from "./core/record-entry.ts";
import { formatThinking, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine } from "./core/host.ts";
import { checkPassed, gitContext, runCheck, type CheckResult } from "./core/verifier.ts";
import { WorkspaceGate, type Overlap } from "./core/workspace-gate.ts";
import { ExecutorRegistry, isActive, type ExecutorRecord } from "./core/executor-registry.ts";
import { Outbox } from "./core/outbox.ts";
import { activity, formatMs, spinner, stats, type Paint } from "./ui/format.ts";
import { FleetView } from "./ui/fleet.ts";
import { ExecutorViewer } from "./ui/viewer.ts";
import { ExecutorWidget } from "./ui/widget.ts";

export const DELEGATE = "delegate_executor";
export const ORCHESTRATOR_SECTION = "pi_orchestrator_profile";
export const RESULT_MESSAGE = "pi-orchestrator-result";
/** A finished live record is dropped this long after it ends, as pi-subagents does. */
export const EVICT_AFTER_MS = 10 * 60_000;
const EVICT_TICK_MS = 60_000;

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

/** What the tool card and the finish notice render; also the tool result's details. */
export interface CardDetails {
  id: number;
  label: string;
  phase: ExecutorRecord["phase"];
  background: boolean;
  stats: string;
  activity: string;
  outcome?: string;
  frame?: string;
  durationMs: number;
  checks?: Array<{ id: string; passed: boolean }>;
  files?: string[];
  report?: string;
}

export function cardDetails(record: ExecutorRecord, extra: Partial<CardDetails> = {}): CardDetails {
  const now = Date.now();
  return {
    id: record.id, label: record.label, phase: record.phase, background: record.background,
    stats: stats(record, now, false), activity: activity(record), outcome: record.outcome,
    frame: spinner(now), durationMs: (record.endedAt ?? now) - (record.startedAt ?? record.queuedAt), ...extra,
  };
}

/**
 * The tool card. While an executor runs, the `● Executors` tree above the
 * editor is its only live view, so the card draws nothing; a background
 * executor's card stays empty, as its result arrives as its own message. A
 * finished blocking executor leaves one line in the transcript, plus the
 * outcome or, expanded, its report.
 */
export function cardLines(d: CardDetails, expanded: boolean, paint: Paint): string[] {
  if (d.background || d.phase === "queued" || d.phase === "running" || d.phase === "checking") return [];
  const dot = ` ${paint.fg("dim", "·")} `;
  const statsText = [d.stats, formatMs(d.durationMs)].filter(Boolean).map((part) => paint.fg("dim", part)).join(dot);
  const failed = d.phase === "failed";
  const icon = d.phase === "done" ? paint.fg("success", "✓") : failed ? paint.fg("error", "✗") : paint.fg("dim", "■");
  const lines = [`${icon} ${paint.fg("toolTitle", paint.bold("Executor"))}  ${paint.fg("muted", d.label)}${dot}${statsText}`];
  const outcome = d.outcome ?? d.phase;
  const color = failed ? "error" : "dim";
  if (!expanded) {
    const checks = d.checks?.length ? ` · checks ${d.checks.map((check) => `${check.id} ${check.passed ? "✓" : "✗"}`).join(" ")}` : "";
    lines.push(paint.fg(color, `  ⎿  ${outcome[0]!.toUpperCase()}${outcome.slice(1)}${checks}`));
    return lines;
  }
  if (d.files?.length) lines.push(paint.fg("dim", `  files: ${d.files.join(", ")}`));
  for (const check of d.checks ?? []) lines.push(paint.fg(check.passed ? "dim" : "error", `  check ${check.id}: ${check.passed ? "passed" : "FAILED"}`));
  const report = (d.report ?? "").split("\n");
  for (const line of report.slice(0, 50)) lines.push(paint.fg("dim", `  ${line}`));
  if (report.length > 50) lines.push(paint.fg("muted", "  … (open /executors for the full transcript)"));
  return lines;
}

export default function orchestratorProfile(pi: ExtensionAPI, options: {
  agentDir?: string;
  sessions?: (ctx: ExtensionContext) => SessionFactory;
  /** Tests open saved conversations without real files. */
  openSaved?: (file: string) => ExecutorRecord["session"];
} = {}): void {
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
  const widget = new ExecutorWidget(registry);
  let viewerCwd = process.cwd();
  let ui: ExtensionContext["ui"] | undefined;
  const fleet = new FleetView(registry, (id) => openViewer(id));
  /** Background runs still in flight; the headless wait uses them. */
  const background = new Set<Promise<void>>();
  /** Check results are reused until an executor changes the workspace again. */
  let workspaceVersion = 0;
  const checkCache = new Map<string, { version: number; result: CheckResult }>();
  let commandsCache: { cwd: string; trusted: boolean; commands: Record<string, CheckCommand> } | undefined;
  let coordinatorBusy = false;
  /** Finished executors recorded on this branch, latest per conversation. */
  let history: ExecutorRecordEntry[] = [];
  let evictTimer: ReturnType<typeof setInterval> | undefined;

  function rehydrate(ctx: ExtensionContext): void {
    history = readRecordEntries(ctx.sessionManager.getBranch() as readonly unknown[]);
  }

  function evict(): void {
    // The viewer may be showing an executor; keep it until it closes.
    registry.evictFinished(EVICT_AFTER_MS, Date.now(), (record) => record.id === fleet.state.viewing);
  }

  function startEviction(): void {
    if (evictTimer) return;
    evictTimer = setInterval(evict, EVICT_TICK_MS);
    evictTimer.unref?.();
  }
  const outbox = new Outbox<CardDetails>(
    (message) => pi.sendMessage({ customType: RESULT_MESSAGE, display: true, content: message.content, details: { executors: message.details } },
      { deliverAs: "steer", triggerTurn: true }),
    () => coordinatorBusy,
  );

  function attach(ctx: ExtensionContext): void {
    if (!ctx.hasUI) return;
    ui = ctx.ui;
    viewerCwd = ctx.cwd;
    widget.attach(ctx.ui);
    fleet.attach(ctx.ui);
  }

  async function openViewer(id: number): Promise<void> {
    const record = registry.get(id);
    if (record) await showViewer(record);
  }

  async function showViewer(record: ExecutorRecord): Promise<void> {
    if (!ui) return;
    await ui.custom<void>((tui, theme, keys, done) =>
      new ExecutorViewer(tui, registry, record, theme as Paint, keys as never, viewerCwd, () => done()), {
      overlay: true,
      overlayOptions: { anchor: "center", width: "90%", maxHeight: "80%" },
    });
  }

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
    attach(ctx);
    rehydrate(ctx);
    startEviction();
  });
  pi.on("session_tree", (_event, ctx) => {
    enforceLoadout();
    rehydrate(ctx);
  });
  pi.on("session_shutdown", () => {
    if (evictTimer) clearInterval(evictTimer);
    evictTimer = undefined;
    outbox.dispose();
    registry.dispose();
    widget.dispose();
    fleet.dispose();
  });

  pi.on("agent_start", () => { coordinatorBusy = true; });
  pi.on("turn_end", (event) => {
    widget.onTurn();
    const message = event.message as { role?: string; stopReason?: string };
    outbox.onTurnEnd(message.role === "assistant" ? message.stopReason : undefined);
  });
  pi.on("agent_end", () => {
    coordinatorBusy = false;
    outbox.onRunEnd();
  });

  pi.on("before_agent_start", (event, ctx) => {
    // Another extension may have re-activated a tool since session start.
    enforceLoadout();
    attach(ctx);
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
      "Set `background: true` only for long work you need not wait for: the call returns at once and the result arrives later as a message. Never predict or invent a pending executor's result; if asked, say it is still running.",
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
  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.hasUI || event.outcome !== "completed") return undefined;
    while (background.size > 0) await Promise.all([...background]);
    const message = outbox.take();
    if (!message) return undefined;
    return {
      entries: [...event.entries, {
        type: "custom_message" as const, customType: RESULT_MESSAGE, display: true,
        content: message.content, details: { executors: message.details },
      }],
      continue: true,
    };
  });

  pi.registerMessageRenderer<{ executors?: CardDetails[] }>(RESULT_MESSAGE, (message, { expanded }, theme) => {
    const all = message.details?.executors ?? [];
    if (all.length === 0) return undefined;
    const paint = theme as unknown as Paint;
    const lines = all.flatMap((d) => {
      const failed = d.phase !== "done";
      const icon = failed ? paint.fg("error", "✗") : paint.fg("success", "✓");
      const head = `${icon} ${paint.bold(d.label)} ${paint.fg("dim", d.outcome ?? d.phase)}`;
      const statsLine = `  ${[d.stats, formatMs(d.durationMs)].filter(Boolean).map((part) => paint.fg("dim", part)).join(paint.fg("dim", " · "))}`;
      const report = (d.report ?? "").trim();
      const preview = expanded
        ? report.split("\n").slice(0, 30).map((line) => paint.fg("dim", `  ${line}`))
        : [paint.fg("dim", `  ⎿  ${report.split("\n")[0]?.slice(0, 80) ?? ""}`)];
      return [head, statsLine, ...preview];
    });
    return new Text(lines.join("\n"), 0, 0);
  });

  /**
   * An earlier executor as a read-only record, from its saved conversation.
   * Without one, the reason the transcript cannot be shown.
   */
  function historicalRecord(entry: ExecutorRecordEntry): ExecutorRecord | string {
    if (!entry.sessionFile) return "its session was not persisted (orchestrator.executor.persistSession was off)";
    if (!existsSync(entry.sessionFile) && !options.openSaved) return `the transcript file is gone: ${entry.sessionFile}`;
    let session: ExecutorRecord["session"];
    try {
      session = options.openSaved ? options.openSaved(entry.sessionFile) : savedConversation(entry.sessionFile);
    } catch (error) {
      return `the transcript could not be read: ${(error as Error).message}`;
    }
    if (!session) return `the transcript file is gone: ${entry.sessionFile}`;
    return {
      id: 0, label: entry.label, task: entry.task, model: entry.model, thinking: entry.thinking, background: false,
      phase: entry.status === "cancelled" ? "stopped" : entry.status === "completed" && entry.verification !== "failed" ? "done" : "failed",
      queuedAt: entry.startedAt, startedAt: entry.startedAt, endedAt: entry.endedAt ?? entry.startedAt,
      turns: entry.turns, maxTurns: config.orchestrator.executor.maxTurns, toolCalls: entry.toolCalls, tokens: entry.tokens,
      touchedFiles: entry.files?.length ?? 0, activeTools: new Map(), responseText: "", outcome: entry.outcome,
      session, sessionFile: entry.sessionFile, sessionId: entry.sessionId, recorded: true, historical: true,
      controller: new AbortController(),
    };
  }

  /** Live records first, then earlier ones the registry no longer holds. */
  function executorChoices(): Array<{ text: string; live?: ExecutorRecord; earlier?: ExecutorRecordEntry }> {
    const live = registry.list().filter((record) => record.session).reverse();
    const liveIds = new Set(live.map((record) => record.sessionId).filter(Boolean));
    const earlier = history.filter((entry) => !liveIds.has(entry.sessionId)).reverse();
    return [
      ...live.map((record) => ({ text: `This session · ${record.label} — ${record.outcome ?? record.phase}`, live: record })),
      ...earlier.map((entry) => ({
        text: `Earlier · ${entry.label} — ${entry.outcome ?? entry.status} · ${entry.sessionId.slice(0, 8)}`, earlier: entry,
      })),
    ];
  }

  pi.registerCommand("executors", {
    description: "Open an executor's conversation: this session's live ones, or earlier ones read-only",
    handler: async (_args, ctx) => {
      attach(ctx);
      rehydrate(ctx);
      const choices = executorChoices();
      if (choices.length === 0) {
        ctx.ui.notify("No executors in this session yet.", "info");
        return;
      }
      const choice = await ctx.ui.select("Executors", choices.map((item) => item.text));
      const picked = choices.find((item) => item.text === choice);
      if (picked?.live) await fleet.view(picked.live.id);
      else if (picked?.earlier) {
        const record = historicalRecord(picked.earlier);
        if (typeof record !== "string") {
          await showViewer(record);
          return;
        }
        const entry = picked.earlier;
        ctx.ui.notify([
          `${entry.label} — ${entry.outcome ?? entry.status}`,
          `The transcript is not available: ${record}.`,
          ...(entry.report ? ["", entry.report] : []),
        ].join("\n"), "info");
      }
    },
  });

  type ToolText = { content: { type: "text"; text: string }[]; details: unknown; isError?: boolean; usage?: Usage };
  const text = (body: string, details: unknown, extra: Record<string, unknown> = {}): ToolText =>
    ({ content: [{ type: "text" as const, text: body }], details, ...extra });

  /** Run one delegation to completion: queue, executor, checks, result. */
  /** Record a finished run in the coordinator's session; once per run, only if it started a session. */
  function appendRecord(record: ExecutorRecord, run: ExecutorRun, result: ExecutionResult | undefined, files: string[]): void {
    if (!record.sessionId || record.recorded) return;
    const entry: ExecutorRecordEntry = {
      sessionId: record.sessionId, label: record.label, task: cap(record.task, TASK_CAP),
      status: result?.status ?? run.status, ...(result ? { verification: result.verificationState } : {}),
      outcome: record.outcome, startedAt: record.startedAt ?? record.queuedAt, endedAt: record.endedAt,
      turns: run.turns, toolCalls: run.toolCalls, tokens: record.tokens, model: record.model, thinking: record.thinking,
      ...(record.sessionFile ? { sessionFile: record.sessionFile } : {}),
      report: cap(run.summary, REPORT_CAP), files,
    };
    try {
      pi.appendEntry(RECORD_ENTRY_TYPE, entry);
    } catch {
      // A session that went away mid-run; the live record still holds it.
      return;
    }
    record.recorded = true;
    history = [...history.filter((item) => item.sessionId !== entry.sessionId), entry];
  }

  async function runDelegation(
    record: ExecutorRecord, params: { task: string; verify?: string[] }, ctx: ExtensionContext,
    role: ReturnType<typeof resolveRole>, resume?: ExecutorRecordEntry,
  ): Promise<ToolText> {
    const executor = config.orchestrator.executor;
    const signal = record.controller.signal;
    const commands = checkCommands(ctx);
    // No list means "run the checks this workspace declares": the zero-config path.
    const requested = params.verify?.length ? [...new Set(params.verify)] : Object.keys(commands);
    const unknownChecks = requested.filter((id) => !commands[id]);
    const resumed = resume ? `, resumed: ${resume.sessionId}` : "";
    const header = `Executor #${record.id} ${role.ref} (${formatThinking(role)})${resumed}`;
    const slot = await gate.executor(signal);
    if (!slot) {
      registry.update(record, { phase: "stopped", outcome: "stopped before it started" });
      return text(`${header}: cancelled before it started.`, cardDetails(record));
    }
    const overlapRecord = gate.begin();
    registry.update(record, { phase: "running", startedAt: overlapRecord.startedAt });
    let run: ExecutorRun | undefined;
    try {
      try {
        run = await runSessionExecutor({
          sessions: (options.sessions ?? piSessionFactory)(ctx),
          role, cwd: ctx.cwd, systemPrompt: EXECUTOR_SYSTEM, task: params.task,
          maxTurns: executor.maxTurns, timeoutMs: executor.timeoutMs, signal,
          persistSession: executor.persistSession, resumeSessionFile: resume?.sessionFile,
          onSession: (session) => {
            record.session = session;
            record.sessionFile = session.sessionFile;
            record.sessionId = session.sessionId ?? `memory-${process.pid}-${record.id}-${record.queuedAt}`;
            registry.changed();
          },
          onEvent: (event) => registry.track(record, event),
          onProgress: (p) => registry.update(record, { turns: p.turns, toolCalls: p.toolCalls, touchedFiles: p.touchedFiles }),
        });
      } finally {
        gate.finish(overlapRecord, run?.touchedFiles ?? [], run?.shellUsed ?? true);
        workspaceVersion += 1;
        slot.release();
      }
      const runnable = requested.filter((id) => commands[id]);
      const checks: CheckResult[] = [];
      if (run.status !== "cancelled" && runnable.length > 0) {
        registry.update(record, { phase: "checking", note: gate.running > 0 ? "waiting for other executors before checks…" : undefined });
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
      const failed = result.status !== "completed" || result.verificationState === "failed";
      registry.update(record, { phase: result.status === "cancelled" ? "stopped" : failed ? "failed" : "done", outcome: outcomeLine(result) });
      const usage = host.settle(run.ledger, "executor", role.ref);
      const spent = usageLine(run.ledger);
      const files = run.touchedFiles.map((file) => relative(ctx.cwd, file) || file);
      appendRecord(record, run, result, files);
      const details = cardDetails(record, {
        checks: checks.map((check) => ({ id: check.id, passed: checkPassed(check) })),
        files, report: run.summary,
      });
      const transcript = transcriptLine(record);
      return text(`${header}${spent ? `, ${spent}` : ""}\n${transcript}${renderResult(result, ctx.cwd)}`,
        { ...details, result, model: role.ref, sessionId: record.sessionId, sessionFile: record.sessionFile }, usage ? { usage } : {});
    } catch (error) {
      const usage = run ? host.settle(run.ledger, "executor", role.ref) : undefined;
      const message = error instanceof Error ? error.message : String(error);
      registry.update(record, { phase: "failed", outcome: `error: ${message}` });
      if (run) appendRecord(record, run, undefined, run.touchedFiles.map((file) => relative(ctx.cwd, file) || file));
      return text(`${header} failed: ${message}`, cardDetails(record, { report: message }), { isError: true, ...(usage ? { usage } : {}) });
    }
  }

  /** Named once in the result, not on every redraw. */
  function transcriptLine(record: ExecutorRecord): string {
    if (record.sessionFile) return `transcript: ${record.sessionFile}\nresume handle: ${record.sessionId}\n`;
    return "";
  }

  /** Resolve `resume` to a saved conversation, or the reason it cannot be continued. */
  function resumeTarget(handle: string, ctx: ExtensionContext): ExecutorRecordEntry | string {
    rehydrate(ctx);
    const live = registry.list().filter((record) => record.sessionId);
    const busy = live.find((record) => isActive(record) && (record.sessionId === handle.trim() || record.sessionId!.startsWith(handle.trim())));
    if (busy) return `Executor "${busy.label}" (${busy.sessionId}) is still running; wait for its result before resuming it.`;
    const found = findRecordEntry(history, handle);
    if (!found) {
      return `No earlier executor matches resume "${handle}". Use the resume handle from a result's \`resume handle:\` line, ` +
        "or delegate a new task.";
    }
    if ("ambiguous" in found) return `resume "${handle}" matches several executors (${found.ambiguous.join(", ")}); give more of the id.`;
    if (!found.sessionFile) {
      return `Executor "${found.label}" cannot be resumed: its session was not persisted (orchestrator.executor.persistSession was off). ` +
        "Delegate a new task with the context it needs.";
    }
    if (!existsSync(found.sessionFile)) {
      return `Executor "${found.label}" cannot be resumed: its transcript file is gone (${found.sessionFile}). Delegate a new task instead.`;
    }
    return found;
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
      label: Type.Optional(Type.String({ description: "3-6 words naming the task, shown while it runs, e.g. \"Add parser tests\"." })),
      task: Type.String({ description: "Self-contained instructions: goal, files, exact change, constraints, and acceptance criteria." }),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Check ids from the configured verification commands, run after the executor." })),
      background: Type.Optional(Type.Boolean({ description: "Return at once; deliver the result as a later message. Default false." })),
      resume: Type.Optional(Type.String({
        description: "Continue an earlier executor's conversation: its `resume handle:` id (or a unique prefix). `task` is then the follow-up instruction.",
      })),
    }),

    // The tool draws its own frame, so an empty card takes no rows at all:
    // running executors show only in the `● Executors` tree.
    renderShell: "self",

    renderCall() {
      return new Container();
    },

    renderResult(result, { expanded }, theme) {
      const d = result.details as CardDetails | undefined;
      const body = result.content[0]?.type === "text" ? result.content[0].text : "";
      // Errors before a run (no model, bad arguments) have no record to draw.
      if (!d || typeof d.id !== "number") return new Text(theme.fg("error", body), 0, 0);
      const lines = cardLines(d, expanded, theme as unknown as Paint);
      const box = new Container();
      for (const line of lines) box.addChild(new Text(line, 0, 0));
      return box;
    },

    async execute(_id, params, signal, onUpdate, ctx: ExtensionContext) {
      const executor = config.orchestrator.executor;
      let role;
      try {
        const fallback = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        role = resolveRole(ctx.modelRegistry, "executor", executor.model, executor.thinking, fallback);
      } catch (error) {
        return text(`Executor unavailable: ${(error as Error).message}`, { error: (error as Error).message }, { isError: true });
      }
      attach(ctx);
      let resume: ExecutorRecordEntry | undefined;
      if (params.resume?.trim()) {
        const target = resumeTarget(params.resume, ctx);
        if (typeof target === "string") return text(target, { error: target }, { isError: true });
        resume = target;
      }
      const label = params.label?.trim() || (resume ? resume.label : params.task.trim().split("\n")[0]!.slice(0, 60));
      const record = registry.create({
        label, task: params.task, model: role.ref, thinking: formatThinking(role),
        background: params.background === true, maxTurns: executor.maxTurns,
      });

      if (!record.background) {
        // Escape on the coordinator stops this executor; FleetView's viewer stops it alone.
        const onAbort = () => record.controller.abort();
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        const stream = () => onUpdate?.(text(`${record.toolCalls} tool uses…`, cardDetails(record)));
        const ticker = setInterval(stream, 80);
        ticker.unref?.();
        const unsubscribe = registry.subscribe(stream);
        stream();
        try {
          return await runDelegation(record, params, ctx, role, resume);
        } finally {
          clearInterval(ticker);
          unsubscribe();
          signal?.removeEventListener("abort", onAbort);
        }
      }

      const job = runDelegation(record, params, ctx, role, resume).then((result) => {
        const body = result.content.map((part) => part.text).join("\n");
        outbox.add(`Background executor #${record.id} (${label}) finished.\n${body}`, cardDetails(record, {
          ...(result.details as Partial<CardDetails>),
        }));
      }).finally(() => background.delete(job));
      background.add(job);
      return text(
        `Executor #${record.id} (${label}) started in the background. Its result will arrive as a message; do not wait or poll for it.`,
        cardDetails(record),
      );
    },
  });
}
