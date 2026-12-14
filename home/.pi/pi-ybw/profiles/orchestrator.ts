/**
 * pi-orchestrator: the session model is a read-only coordinator. It reads,
 * plans, and reviews; `delegate_executor` hands implementation to an isolated
 * executor on a cheaper model, then runs trusted verification commands.
 *
 * Loaded only by the `pi-orchestrator` launcher with `-e`; plain `pi` never sees it.
 */
import { existsSync } from "node:fs";
import { relative } from "node:path";
import { defineTool, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import type { Usage } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { defaultAgentDir, resolveCheckCommands, resolveExecutorCodemode, type CheckCommand } from "./core/config.ts";
import { ensureSharedCacheWarm } from "./core/cache-warm.ts";
import { runSessionExecutor, type ExecutorRun, type SessionFactory } from "./core/executor-runtime.ts";
import { piSessionFactory, savedConversation } from "./core/executor-session.ts";
import {
  cap, findRecordEntry, readRecordEntries, RECORD_ENTRY_TYPE, REPORT_CAP, TASK_CAP, type ExecutorRecordEntry,
} from "./core/record-entry.ts";
import { formatThinking, resolveRole } from "./core/model.ts";
import { setupProfile, usageLine } from "./core/host.ts";
import { setSnippet, type AgentRole, type PromptVars } from "./core/prompts.ts";
import { checkPassed, gitContext, runCheck, type CheckResult } from "./core/verifier.ts";
import { WorkspaceGate, type Overlap } from "./core/workspace-gate.ts";
import { ExecutorRegistry, isActive, type ExecutorRecord } from "./core/executor-registry.ts";
import { Outbox } from "./core/outbox.ts";
import { TASK_ENTRY_TYPE, TaskBoard, type TaskStatus } from "./core/task-board.ts";
import { activity, formatMs, stats, type Paint } from "./ui/format.ts";
import { FleetView, type DockMeta } from "./ui/fleet.ts";
import { ExecutorViewer } from "./ui/viewer.ts";

export const DELEGATE = "delegate_executor";
export const MANAGE_EXECUTORS = "manage_executors";
export const ORCHESTRATOR_SECTION = "pi_orchestrator_profile";
export const RESULT_MESSAGE = "pi-orchestrator-result";
const READONLY_TOOLS = ["read", "grep", "find", "ls"];
/** A finished live record is dropped this long after it ends, as pi-subagents does. */
export const EVICT_AFTER_MS = 10 * 60_000;
const EVICT_TICK_MS = 60_000;

export interface ExecutionResult {
  status: ExecutorRun["status"] | "failed";
  verificationState: "verified" | "failed" | "not_independently_verified";
  summary: string;
  touchedFiles: string[];
  outOfScopeFiles?: string[];
  mode?: "edit" | "readonly";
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
  if (result.outOfScopeFiles?.length) {
    lines.push(`Warning: wrote outside declared files scope: ${result.outOfScopeFiles.map((file) => relative(cwd, file) || file).join(", ")}`);
  }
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
    durationMs: (record.endedAt ?? now) - (record.startedAt ?? record.queuedAt), ...extra,
  };
}

/**
 * The dock shows live executors. Background results arrive as messages.
 * A finished blocking executor leaves a summary and an expandable report.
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
  /** The prompt files; default `<agent dir>/profiles`. */
  promptsDir?: string;
  sessions?: (ctx: ExtensionContext) => SessionFactory;
  /** Tests open saved conversations without real files. */
  openSaved?: (file: string) => ExecutorRecord["session"];
} = {}): void {
  const agentDir = options.agentDir ?? defaultAgentDir();
  const host = setupProfile(pi, "orchestrator", {
    agentDir: options.agentDir,
    promptsDir: options.promptsDir,
    roles: ["orchestrator", "executor"],
    vars: (role, ctx) => promptVars(role, ctx),
    onReload: (next) => {
      allowed = new Set(next.orchestrator.coordinator.allowedTools);
      gate.maxParallel = next.orchestrator.executor.maxParallel;
      commandsCache = undefined;
      cacheWarm.sync();
      enforceLoadout();
    },
    describe: (ctx) => {
      const e = host.config.orchestrator.executor;
      const cm = resolveExecutorCodemode(e.codemode, agentDir) ? ", codemode" : "";
      const turnsLimit = e.maxTurns > 0 ? `≤${e.maxTurns} turns` : "unlimited turns";
      const timeLimit = e.timeoutMs > 0 ? `${Math.round(e.timeoutMs / 1000)}s` : "unlimited";
      const idleLimit = e.idleTimeoutMs > 0 ? `${Math.round(e.idleTimeoutMs / 1000)}s` : "unlimited";
      return [
        `Coordinator tools: ${readOnly(ctx).join(", ")}`,
        `Cache warming: ${cacheWarm.describe()}`,
        `Executor: ${e.model ?? "(session model)"}, thinking ${e.thinking}${cm}, ${turnsLimit}, timeout ${timeLimit} (idle ${idleLimit}), ${e.maxParallel} in parallel`,
        `Checks: ${Object.keys(checkCommands(ctx)).join(", ") || "(none configured)"}`,
      ];
    },
  });
  const cacheWarm = ensureSharedCacheWarm(pi, {
    owner: "orchestrator",
    enabled: () => host.config.orchestrator.coordinator.cacheWarm,
    ttlSec: () => host.config.orchestrator.coordinator.cacheWarmTtlSec,
    maxActiveSec: () => host.config.orchestrator.coordinator.cacheWarmMaxActiveSec,
    hasActiveExecutors: () => registry.active().length > 0,
  });
  const cfg = () => host.config;
  const prompts = host.prompts;
  let allowed = new Set(cfg().orchestrator.coordinator.allowedTools);
  const gate = new WorkspaceGate(cfg().orchestrator.executor.maxParallel);
  const registry = new ExecutorRegistry();
  const tasks = new TaskBoard();
  let viewerCwd = process.cwd();
  let ui: ExtensionContext["ui"] | undefined;

  function dockMeta(): DockMeta | undefined {
    const all = tasks.list();
    if (all.length === 0) return undefined;
    const done = all.filter((t) => t.status === "completed").length;
    const dockTasks = all.map((task) => {
      const status = tasks.effectiveStatus(task);
      const waitingOn = status === "blocked" ? tasks.unmetDependencies(task) : undefined;
      return {
        id: task.id,
        title: task.title,
        status,
        ...(waitingOn?.length ? { waitingOn } : {}),
      };
    });
    return { badge: `Tasks ${done}/${all.length}`, tasks: dockTasks };
  }

  const fleet = new FleetView(registry, (id) => openViewer(id), undefined, dockMeta);
  /** Background runs still in flight, keyed by executor id. */
  const background = new Map<number, Promise<void>>();
  /** Check results are reused until an executor changes the workspace again. */
  let workspaceVersion = 0;
  const checkCache = new Map<string, { version: number; result: CheckResult }>();
  let commandsCache: { cwd: string; trusted: boolean; commands: Record<string, CheckCommand> } | undefined;
  let coordinatorBusy = false;
  /** Finished executors recorded on this branch, latest per conversation. */
  let history: ExecutorRecordEntry[] = [];
  let evictTimer: ReturnType<typeof setInterval> | undefined;

  function persistTasks(): void {
    try {
      pi.appendEntry(TASK_ENTRY_TYPE, { tasks: tasks.snapshot() });
    } catch {
      // Ignore if session is not writable.
    }
    fleet.update();
  }

  function rehydrate(ctx: ExtensionContext): void {
    const branch = ctx.sessionManager.getBranch() as readonly unknown[];
    history = readRecordEntries(branch);
    tasks.rehydrate(branch);
    fleet.update();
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
    const { commands, warnings } = resolveCheckCommands(cfg(), ctx.cwd, trusted);
    for (const warning of warnings) ctx.ui.notify(`pi-orchestrator: ${warning}`, "warning");
    commandsCache = { cwd: ctx.cwd, trusted, commands };
    return commands;
  }

  /** `{{var}}` values: the coordinator's section sees the checks, the executor its own model. */
  function promptVars(role: AgentRole, ctx: ExtensionContext): PromptVars {
    const ids = Object.keys(checkCommands(ctx));
    const executorModel = cfg().orchestrator.executor.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
    const coordinatorModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
    return {
      checks: ids.length ? ids.join(", ") : "none — results will be unverified; say so instead of assuming",
      maxParallel: cfg().orchestrator.executor.maxParallel,
      workspace: ctx.cwd,
      model: role === "executor" ? executorModel : coordinatorModel,
    };
  }

  /** Allowed tools that exist, plus coordinator orchestration tools, in registry order. */
  function readOnly(_ctx?: ExtensionContext): string[] {
    const names = pi.getAllTools().map((tool) => tool.name);
    return [...names.filter((name) => allowed.has(name)), DELEGATE, MANAGE_EXECUTORS];
  }

  function enforceLoadout(): void {
    const next = readOnly();
    const current = pi.getActiveTools();
    // setActiveTools rebuilds the system prompt; only call it on a change.
    if (next.length !== current.length || next.some((name, index) => name !== current[index])) pi.setActiveTools(next);
  }

  pi.on("session_start", (_event, ctx) => {
    registerDelegate(ctx);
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
    cacheWarm.dispose();
    outbox.dispose();
    registry.dispose();
    fleet.dispose();
  });

  pi.on("agent_start", () => { coordinatorBusy = true; });
  pi.on("turn_end", (event) => {
    fleet.onTurn();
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
    // An edited agent.md takes effect on this turn.
    registerDelegate(ctx);
    const section = prompts.load("orchestrator", promptVars("orchestrator", ctx)).body;
    // Pi read the tool snippets before this handler ran; give it this turn's.
    setSnippet(event.systemPromptOptions, DELEGATE, prompts.load("executor", promptVars("executor", ctx)).frontmatter.snippet);
    event.systemPromptOptions.sections ??= {};
    if (section) event.systemPromptOptions.sections[ORCHESTRATOR_SECTION] = section;
    else delete event.systemPromptOptions.sections[ORCHESTRATOR_SECTION];
  });

  // Defense in depth: the loadout hides write tools, but another extension or
  // a codemode script could still reach one.
  pi.on("tool_call", (event) => {
    if (event.toolName === DELEGATE || event.toolName === MANAGE_EXECUTORS || allowed.has(event.toolName)) return undefined;
    return {
      block: true,
      reason: `pi-orchestrator: the coordinator is read-only, so ${event.toolName} is blocked. Delegate the change with ${DELEGATE}.`,
    };
  });

  // Print and JSON modes end when the coordinator stops: wait for background
  // executors and hand their results to one more turn.
  pi.on("agent_before_settle", async (event, ctx) => {
    if (ctx.hasUI || event.outcome !== "completed") return undefined;
    while (background.size > 0) await Promise.all([...background.values()]);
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
      turns: entry.turns, maxTurns: cfg().orchestrator.executor.maxTurns, toolCalls: entry.toolCalls, tokens: entry.tokens,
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

  type DelegateParams = {
    task: string;
    verify?: string[];
    files?: string[];
    idleTimeoutMs?: number;
  };

  /** Append declared write scope and resolved verification commands to the executor system prompt only when present. */
  function buildExecutorSystemPrompt(base: string, mode: "edit" | "readonly", files: readonly string[] | undefined, runnable: readonly string[], commands: Record<string, CheckCommand>): string {
    const extras: string[] = [];
    if (mode === "readonly") {
      extras.push("Mode: READ-ONLY investigation. You only have read/search tools; do not attempt to modify files. Report findings with exact file paths and line numbers.");
    } else if (files?.length) {
      extras.push(`Declared write scope (stay strictly within these paths unless impossible; report if another file is required): ${files.join(", ")}`);
    }
    if (mode !== "readonly" && runnable.length > 0) {
      const list = runnable.map((id) => `- ${id}: ${commands[id]!.argv.join(" ")}`).join("\n");
      extras.push(`Verification checks that will run independently after you finish (run them yourself first if possible):\n${list}`);
    }
    return extras.length ? `${base}\n\n${extras.join("\n\n")}` : base;
  }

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
    record: ExecutorRecord, params: DelegateParams, ctx: ExtensionContext,
    role: ReturnType<typeof resolveRole>, resume?: ExecutorRecordEntry,
  ): Promise<ToolText> {
    const config = cfg();
    const executor = config.orchestrator.executor;
    const { taskId, mode = "edit" } = record;
    const files = params.files?.map((file) => file.trim()).filter(Boolean);
    const taskFiles = taskId ? tasks.get(taskId)?.files : undefined;
    const declaredFiles = mode === "readonly" ? undefined : files?.length ? files : taskFiles;
    const maxTurns = executor.maxTurns;
    const idleTimeoutMs = params.idleTimeoutMs !== undefined && Number.isFinite(params.idleTimeoutMs)
      ? Math.max(0, Math.floor(params.idleTimeoutMs))
      : executor.idleTimeoutMs;
    const signal = record.controller.signal;
    const commands = checkCommands(ctx);
    // Omitting `verify` runs all workspace checks in edit mode; explicit `verify: []` or readonly mode skips checks.
    const requested = mode === "readonly"
      ? []
      : params.verify !== undefined ? [...new Set(params.verify)] : Object.keys(commands);
    const unknownChecks = requested.filter((id) => !commands[id]);
    const runnable = requested.filter((id) => commands[id]);
    const resumed = resume ? `, resumed: ${resume.sessionId}` : "";
    const modeTag = mode === "readonly" ? ", readonly" : "";
    const header = `Executor #${record.id} ${role.ref} (${formatThinking(role)}${modeTag})${resumed}`;
    const prompt = prompts.require("executor", promptVars("executor", ctx));
    if ("error" in prompt) {
      registry.update(record, { phase: "failed", outcome: prompt.error });
      return text(`${header}: did not run: ${prompt.error}`, cardDetails(record), { isError: true });
    }
    const slot = await gate.executor(signal, declaredFiles, ctx.cwd);
    if (!slot) {
      registry.update(record, { phase: "stopped", outcome: "stopped before it started" });
      return text(`${header}: cancelled before it started.`, cardDetails(record));
    }
    // A prerequisite can reopen while this executor waits for a slot.
    const blocked = taskId && tasks.delegationError(taskId);
    if (blocked) {
      slot.release();
      registry.update(record, { phase: "failed", outcome: blocked });
      return text(`${header}: did not run: ${blocked}`, cardDetails(record), { isError: true });
    }
    const overlapRecord = mode === "readonly" ? undefined : gate.begin();
    let run: ExecutorRun | undefined;
    try {
      try {
        registry.update(record, { phase: "running", startedAt: overlapRecord?.startedAt ?? Date.now(), maxTurns });
        if (taskId) {
          tasks.update(taskId, { status: "in_progress", owner: `#${record.id} ${record.label}` });
          persistTasks();
        }
        const systemPrompt = buildExecutorSystemPrompt(prompt.body, mode, declaredFiles, runnable, commands);
        const codemode = resolveExecutorCodemode(executor.codemode, agentDir);
        run = await runSessionExecutor({
          sessions: (options.sessions ?? piSessionFactory)(ctx),
          role, cwd: ctx.cwd, systemPrompt, wrapUp: prompt.frontmatter.wrapUp, task: params.task,
          maxTurns, timeoutMs: executor.timeoutMs, idleTimeoutMs,
          declaredFiles,
          tools: mode === "readonly" ? READONLY_TOOLS : undefined,
          codemode,
          signal,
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
        if (overlapRecord) {
          gate.finish(overlapRecord, run?.touchedFiles ?? [], run ? run.shellUsed : false);
          if (run && (run.touchedFiles.length > 0 || run.shellUsed)) workspaceVersion += 1;
        }
        slot.release();
      }
      const checks: CheckResult[] = [];
      let checkCancelled = false;
      if (run.status !== "cancelled" && runnable.length > 0) {
        registry.update(record, { phase: "checking", note: gate.running > 0 ? "waiting for other executors before checks…" : undefined });
        const quiet = await gate.quiet(signal);
        registry.update(record, { note: undefined });
        if (!quiet) {
          checkCancelled = true;
        } else {
          try {
            for (const id of runnable) {
              const cached = checkCache.get(id);
              const check = cached?.version === workspaceVersion ? cached.result : await runCheck(id, commands[id]!, {
                cwd: ctx.cwd, timeoutMs: config.verification.defaultTimeoutMs,
                maxOutputChars: config.verification.maxOutputChars, signal,
              });
              if (!check.cancelled) checkCache.set(id, { version: workspaceVersion, result: check });
              checks.push(check);
              if (check.cancelled) {
                checkCancelled = true;
                break;
              }
            }
          } finally {
            quiet.release();
          }
        }
      }
      if (checkCancelled && run.status === "completed") {
        run = { ...run, status: "cancelled", stopReason: "Cancelled by the user during verification." };
      }
      const overlap = overlapRecord ? gate.overlap(overlapRecord) : undefined;
      const outcome = classify(run, checks, unknownChecks, overlap);
      if (run.outOfScopeFiles?.length) {
        const rel = run.outOfScopeFiles.map((file) => relative(ctx.cwd, file) || file).join(", ");
        outcome.unresolvedIssues.push(`Executor wrote outside its declared files scope: ${rel}.`);
      }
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
        ...(run.outOfScopeFiles?.length ? { outOfScopeFiles: run.outOfScopeFiles } : {}),
        mode,
        shellUsed: run.shellUsed,
        checks, unknownChecks,
        turns: run.turns,
        durationMs: run.durationMs + checks.reduce((sum, check) => sum + check.durationMs, 0),
        ...(overlap?.concurrent ? { overlap } : {}),
      };
      if (mode !== "readonly" && config.verification.gitContext === "auto") {
        const status = gitContext(ctx.cwd);
        if (status) result.gitContext = status;
      }
      const failed = result.status !== "completed" || result.verificationState === "failed";
      registry.update(record, { phase: result.status === "cancelled" ? "stopped" : failed ? "failed" : "done", outcome: outcomeLine(result) });
      let taskNote = "";
      if (taskId && tasks.get(taskId)) {
        const updated = tasks.update(taskId, {
          status: failed ? "failed" : "completed",
          owner: record.sessionId ?? `#${record.id}`,
          note: outcomeLine(result),
        });
        persistTasks();
        if (updated.unblocked.length > 0) {
          taskNote = `\nUnblocked tasks: ${updated.unblocked.map((t) => `[${t.id}] ${t.title}`).join(", ")}\n`;
        }
      }
      const usage = host.settle(run.ledger, "executor", role.ref);
      const spent = usageLine(run.ledger);
      const files = run.touchedFiles.map((file) => relative(ctx.cwd, file) || file);
      appendRecord(record, run, result, files);
      const details = cardDetails(record, {
        checks: checks.map((check) => ({ id: check.id, passed: checkPassed(check) })),
        files, report: run.summary,
      });
      const transcript = transcriptLine(record);
      return text(`${header}${spent ? `, ${spent}` : ""}\n${transcript}${taskNote}${renderResult(result, ctx.cwd)}`,
        { ...details, result, model: role.ref, sessionId: record.sessionId, sessionFile: record.sessionFile }, usage ? { usage } : {});
    } catch (error) {
      const usage = run ? host.settle(run.ledger, "executor", role.ref) : undefined;
      const message = error instanceof Error ? error.message : String(error);
      registry.update(record, { phase: "failed", outcome: `error: ${message}` });
      if (taskId && tasks.get(taskId)) {
        tasks.update(taskId, { status: "failed", note: message });
        persistTasks();
      }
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

  /** The tool's description and snippet as last registered, to re-register only on a change. */
  let toolText: string | undefined;

  /** Register (or re-register, after an agent.md edit) the delegate tool with its text from the file. */
  function registerDelegate(ctx?: ExtensionContext): void {
    const fields = prompts.load("executor", ctx ? promptVars("executor", ctx) : { maxParallel: cfg().orchestrator.executor.maxParallel }).frontmatter;
    const description = fields.description ?? DELEGATE;
    const next = JSON.stringify([description, fields.snippet]);
    if (next === toolText) return;
    toolText = next;
    pi.registerTool(delegateTool(description, fields.snippet));
  }

  /** Resolve a target reference (`#id`, `id`, or `sessionId` prefix) to a live executor record. */
  function findLiveExecutor(target: string): ExecutorRecord | string {
    const raw = target.trim().replace(/^#/, "");
    if (!raw) return "Specify an executor target (numeric id or resume handle prefix).";
    if (/^\d+$/.test(raw)) {
      const byId = registry.get(Number(raw));
      return byId ?? `No live executor with id #${raw}.`;
    }
    const matches = registry.list().filter((r) => r.sessionId && (r.sessionId === raw || r.sessionId.startsWith(raw)));
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) return `Target "${target}" matches several live executors (${matches.map((m) => `#${m.id}`).join(", ")}).`;
    return `No live executor matching "${target}".`;
  }

  const manageTool = () => defineTool({
    name: MANAGE_EXECUTORS,
    label: "Manage Executors & Tasks",
    description:
      "Inspect, steer, stop, or wait on running/background executors, and manage the shared task board with dependencies.",
    promptSnippet: "Inspect, steer, stop, or wait on executors, and track shared tasks with dependencies.",
    parameters: Type.Object({
      action: Type.Union([
        Type.Literal("status"),
        Type.Literal("steer"),
        Type.Literal("stop"),
        Type.Literal("wait"),
        Type.Literal("task_create"),
        Type.Literal("task_update"),
        Type.Literal("task_list"),
      ], { description: "Control action to perform." }),
      target: Type.Optional(Type.String({ description: "Executor id (e.g. '1' or '#1') or resume handle prefix for steer/stop/wait." })),
      message: Type.Optional(Type.String({ description: "Steering instruction for action='steer'." })),
      taskId: Type.Optional(Type.String({ description: "Task id for task_create (optional) or task_update (required)." })),
      title: Type.Optional(Type.String({ description: "Task title for task_create." })),
      status: Type.Optional(Type.Union([
        Type.Literal("pending"),
        Type.Literal("in_progress"),
        Type.Literal("completed"),
        Type.Literal("failed"),
      ], { description: "New task status for task_update." })),
      dependsOn: Type.Optional(Type.Array(Type.String(), { description: "Prerequisite task ids for task_create." })),
      files: Type.Optional(Type.Array(Type.String(), { description: "Owned file/directory paths for a task." })),
      owner: Type.Optional(Type.String({ description: "Assigned executor or role label for a task." })),
      note: Type.Optional(Type.String({ description: "Short progress or outcome note for a task." })),
    }),

    async execute(_id, params, signal, _onUpdate, ctx: ExtensionContext) {
      rehydrate(ctx);
      if (params.action === "status") {
        const live = registry.list();
        const now = Date.now();
        const execLines = live.length === 0
          ? ["No live executors in this session."]
          : live.map((r) => {
            const handle = r.sessionId ? ` · handle ${r.sessionId}` : "";
            const bg = r.background ? " (bg)" : "";
            return `- #${r.id} [${r.phase}] ${r.label}${bg} · ${stats(r, now)}${r.outcome ? ` · ${r.outcome}` : ""}${handle}`;
          });
        const board = tasks.list().length > 0 ? `\n\nTask board:\n${tasks.format()}` : "";
        return text(`${execLines.join("\n")}${board}`, { count: live.length });
      }
      if (params.action === "steer") {
        if (!params.target || !params.message?.trim()) {
          return text("steer requires both `target` and a non-empty `message`.", { error: "invalid_args" }, { isError: true });
        }
        const found = findLiveExecutor(params.target);
        if (typeof found === "string") return text(found, { error: found }, { isError: true });
        const ok = registry.steer(found.id, params.message);
        if (!ok) return text(`Executor #${found.id} (${found.label}) is not running (phase: ${found.phase}); cannot steer.`, { error: "not_running" }, { isError: true });
        return text(`Steered executor #${found.id} (${found.label}). It will read the message before its next model call.`, { id: found.id });
      }
      if (params.action === "stop") {
        if (!params.target) return text("stop requires `target`.", { error: "invalid_args" }, { isError: true });
        const found = findLiveExecutor(params.target);
        if (typeof found === "string") return text(found, { error: found }, { isError: true });
        const ok = registry.stop(found.id);
        if (!ok) return text(`Executor #${found.id} (${found.label}) is already ${found.phase}.`, { id: found.id });
        return text(`Stopping executor #${found.id} (${found.label}).`, { id: found.id });
      }
      if (params.action === "wait") {
        const targets: Promise<void>[] = [];
        if (params.target) {
          const found = findLiveExecutor(params.target);
          if (typeof found === "string") return text(found, { error: found }, { isError: true });
          const job = background.get(found.id);
          if (job) targets.push(job);
        } else {
          targets.push(...background.values());
        }
        if (targets.length === 0) return text("No matching background executors are currently running.", { waited: 0 });
        await new Promise<void>((resolve) => {
          const onAbort = () => resolve();
          if (signal?.aborted) { resolve(); return; }
          signal?.addEventListener("abort", onAbort, { once: true });
          void Promise.allSettled(targets).then(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          });
        });
        if (signal?.aborted) return text("Stopped waiting for background executors (cancelled).", { cancelled: true });
        const summary = registry.list().map((r) => `- #${r.id} [${r.phase}] ${r.label}${r.outcome ? `: ${r.outcome}` : ""}`).join("\n");
        return text(`Background executors settled:\n${summary}`, { waited: targets.length });
      }
      if (params.action === "task_create") {
        if (!params.title?.trim()) return text("task_create requires a non-empty `title`.", { error: "invalid_args" }, { isError: true });
        try {
          const item = tasks.create({
            id: params.taskId, title: params.title, dependsOn: params.dependsOn,
            owner: params.owner, files: params.files, note: params.note,
          });
          persistTasks();
          return text(`Created task [${item.id}] ${item.title} (${tasks.effectiveStatus(item)}).\n\n${tasks.format()}`, { task: item });
        } catch (error) {
          return text((error as Error).message, { error: (error as Error).message }, { isError: true });
        }
      }
      if (params.action === "task_update") {
        if (!params.taskId?.trim()) return text("task_update requires `taskId`.", { error: "invalid_args" }, { isError: true });
        try {
          const { item, unblocked } = tasks.update(params.taskId, {
            status: params.status as TaskStatus | undefined,
            owner: params.owner, files: params.files, note: params.note,
          });
          persistTasks();
          const extra = unblocked.length > 0 ? `\nUnblocked: ${unblocked.map((t) => `[${t.id}] ${t.title}`).join(", ")}` : "";
          return text(`Updated task [${item.id}] -> ${tasks.effectiveStatus(item)}.${extra}\n\n${tasks.format()}`, { task: item, unblocked });
        } catch (error) {
          return text((error as Error).message, { error: (error as Error).message }, { isError: true });
        }
      }
      const assigned = new Set(registry.active().map((record) => record.taskId));
      const ready = tasks.ready().filter((task) => !assigned.has(task.id));
      const readyLine = ready.length > 0 ? `\n\nReady to delegate: ${ready.map((t) => `[${t.id}] ${t.title}`).join(", ")}` : "";
      return text(`${tasks.format()}${readyLine}`, { count: tasks.list().length });
    },
  });

  const delegateTool = (description: string, snippet: string | undefined) => defineTool({
    name: DELEGATE,
    label: "Delegate to Executor",
    description,
    ...(snippet ? { promptSnippet: snippet } : {}),
    parameters: Type.Object({
      label: Type.Optional(Type.String({ description: "3-6 words naming the task, shown while it runs, e.g. \"Add parser tests\"." })),
      task: Type.String({ description: "Self-contained instructions: goal, files, exact change, constraints, and acceptance criteria." }),
      mode: Type.Optional(Type.Union([Type.Literal("edit"), Type.Literal("readonly")], {
        description: "edit (default: read/bash/edit/write + checks) or readonly (read/grep/find/ls only, no checks, conflict-free parallel research).",
      })),
      files: Type.Optional(Type.Array(Type.String(), {
        description: "File or directory paths for this edit. Defaults to the board task's files. Overlapping edits run in sequence.",
      })),
      verify: Type.Optional(Type.Array(Type.String(), { description: "Check ids from the configured verification commands, run after the executor. Pass [] to skip checks." })),
      model: Type.Optional(Type.String({ description: "Optional model override (provider/modelId) for this executor." })),
      idleTimeoutMs: Type.Optional(Type.Number({ description: "Optional idle watchdog override in ms for this executor (0 disables idle timeout for long silent commands)." })),
      taskId: Type.Optional(Type.String({ description: "Board task id (e.g. 'T1'). Complete its prerequisites first. Only one live executor can own each task." })),
      background: Type.Optional(Type.Boolean({ description: "Return at once; deliver the result as a later message. Default false." })),
      resume: Type.Optional(Type.String({
        description: "Continue an earlier executor's conversation: its `resume handle:` id (or a unique prefix). `task` is then the follow-up instruction.",
      })),
    }),

    // The tool draws its own frame, so an empty card takes no rows at all:
    // the dock shows running executors.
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
      const executor = cfg().orchestrator.executor;
      let role;
      try {
        const fallback = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
        role = resolveRole(ctx.modelRegistry, "executor", params.model?.trim() || executor.model, executor.thinking, fallback);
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
      const taskId = params.taskId?.trim();
      if (taskId !== undefined) {
        const error = tasks.delegationError(taskId);
        if (error) return text(error, { error }, { isError: true });
        const owner = registry.active().find((other) => other.taskId === taskId);
        if (owner) {
          const reason = `Task "${taskId}" is already assigned to executor #${owner.id} (${owner.phase}).`;
          return text(reason, { error: reason }, { isError: true });
        }
      }
      const label = params.label?.trim() || (resume ? resume.label : params.task.trim().split("\n")[0]!.slice(0, 60));
      const record = registry.create({
        label, task: params.task, model: role.ref, thinking: formatThinking(role),
        background: params.background === true, mode: params.mode === "readonly" ? "readonly" : "edit",
        taskId,
        maxTurns: executor.maxTurns,
      });

      if (!record.background) {
        // Escape on the coordinator stops this executor; FleetView's viewer stops it alone.
        const onAbort = () => record.controller.abort();
        if (signal?.aborted) onAbort();
        else signal?.addEventListener("abort", onAbort, { once: true });
        const stream = () => onUpdate?.(text(`${record.toolCalls} tool uses…`, cardDetails(record)));
        // The card draws nothing mid-run, so only real executor events refresh it.
        const unsubscribe = registry.subscribe(stream);
        stream();
        try {
          return await runDelegation(record, params, ctx, role, resume);
        } finally {
          unsubscribe();
          signal?.removeEventListener("abort", onAbort);
        }
      }

      const job = runDelegation(record, params, ctx, role, resume).then((result) => {
        const body = result.content.map((part) => part.text).join("\n");
        outbox.add(`Background executor #${record.id} (${label}) finished.\n${body}`, cardDetails(record, {
          ...(result.details as Partial<CardDetails>),
        }));
      }).finally(() => background.delete(record.id));
      background.set(record.id, job);
      return text(
        `Executor #${record.id} (${label}) started in the background. Its result will arrive as a message; do not wait or poll for it.`,
        cardDetails(record),
      );
    },
  });

  pi.registerTool(manageTool());
  registerDelegate();
}
