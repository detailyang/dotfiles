/**
 * Profile configuration: ~/.pi/agent/profiles/config.json, plus verification
 * commands from <cwd>/.pi/pi-profiles.json when the project is trusted.
 *
 * This module has no runtime Pi imports: the launcher runs it with plain Node
 * before Pi starts.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { detectChecks } from "./detect.ts";

export const CONFIG_FILE = "profiles/config.json";
export const LEGACY_CONFIG_FILE = "pi-profiles.json";
export const PROJECT_CONFIG_FILE = "pi-profiles.json";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;

/** A model as Pi's `--model` takes it: `provider/modelId`, or a model id alone. */
export type ModelRef = string;
export type CheckCommand = { argv: string[]; timeoutMs?: number };

export interface ProfilesConfig {
  advisor: {
    model?: ModelRef;
    thinking: ThinkingLevel;
    maxOutputTokens: number;
    maxCallsPerTurn: number;
    maxCallsPerSession: number;
    maxRetries: number;
    nudgeAfterFailures: number;
    timeoutMs: number;
    contextChars: number;
  };
  orchestrator: {
    coordinator: { model?: ModelRef; thinking?: ThinkingLevel; allowedTools: string[]; cacheWarm: boolean; cacheWarmTtlSec: number; cacheWarmMaxActiveSec: number };
    executor: { model?: ModelRef; thinking: ThinkingLevel; codemode?: boolean; maxTurns: number; timeoutMs: number; idleTimeoutMs: number; maxParallel: number; persistSession: boolean };
  };
  verification: {
    gitContext: "off" | "auto";
    defaultTimeoutMs: number;
    maxOutputChars: number;
    commands: Record<string, CheckCommand>;
  };
}

export function defaultConfig(): ProfilesConfig {
  return {
    advisor: {
      thinking: "high", maxOutputTokens: 16_384, maxCallsPerTurn: 3, maxCallsPerSession: 0, maxRetries: 2, nudgeAfterFailures: 2, timeoutMs: 600_000, contextChars: 24_000,
    },
    orchestrator: {
      coordinator: { allowedTools: ["read", "grep", "find", "ls", "codemode"], cacheWarm: true, cacheWarmTtlSec: 300, cacheWarmMaxActiveSec: 5_400 },
      executor: { thinking: "medium", maxTurns: 0, timeoutMs: 0, idleTimeoutMs: 900_000, maxParallel: 4, persistSession: true },
    },
    verification: { gitContext: "off", defaultTimeoutMs: 300_000, maxOutputChars: 8_000, commands: {} },
  };
}

/**
 * Find a configured model: `provider/modelId` first (the id may contain
 * slashes, as in `magpie/group/deepseek`), then a model id that only one
 * provider has.
 */
export function findModel<M extends { provider: string; id: string }>(models: readonly M[], ref: string): M | undefined {
  const exact = models.find((model) => `${model.provider}/${model.id}` === ref);
  if (exact) return exact;
  const byId = models.filter((model) => model.id === ref);
  return byId.length === 1 ? byId[0] : undefined;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

class Reader {
  readonly warnings: string[] = [];
  private readonly source: string;
  constructor(source: string) {
    this.source = source;
  }

  section(raw: Record<string, unknown>, key: string, path: string): Record<string, unknown> {
    const value = raw[key];
    if (value === undefined) return {};
    if (isRecord(value)) return value;
    this.warn(`${path}${key} must be an object`);
    return {};
  }

  warn(message: string): void {
    this.warnings.push(`${this.source}: ${message}; using the default`);
  }

  int(raw: Record<string, unknown>, key: string, path: string, fallback: number, min: number, max: number): number {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value === "number" && Number.isInteger(value) && value >= min && value <= max) return value;
    this.warn(`${path}${key} must be an integer from ${min} to ${max}`);
    return fallback;
  }

  bool(raw: Record<string, unknown>, key: string, path: string, fallback: boolean): boolean {
    const value = raw[key];
    if (value === undefined) return fallback;
    if (typeof value === "boolean") return value;
    this.warn(`${path}${key} must be true or false`);
    return fallback;
  }

  optionalBool(raw: Record<string, unknown>, key: string, path: string): boolean | undefined {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value === "boolean") return value;
    this.warn(`${path}${key} must be true or false`);
    return undefined;
  }

  model(raw: Record<string, unknown>, key: string, path: string): ModelRef | undefined {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (typeof value === "string" && value.trim() && !/\s/.test(value.trim())) return value.trim();
    this.warn(`${path}${key} must be a model reference such as "provider/modelId"`);
    return undefined;
  }

  thinking(raw: Record<string, unknown>, key: string, path: string): ThinkingLevel | undefined {
    const value = raw[key];
    if (value === undefined) return undefined;
    if (THINKING_LEVELS.includes(value as ThinkingLevel)) return value as ThinkingLevel;
    this.warn(`${path}${key} must be one of ${THINKING_LEVELS.join("|")}`);
    return undefined;
  }

  commands(raw: unknown, path: string): Record<string, CheckCommand> {
    const commands: Record<string, CheckCommand> = {};
    if (raw === undefined) return commands;
    if (!isRecord(raw)) {
      this.warn(`${path} must be an object of id → argv`);
      return commands;
    }
    for (const [id, value] of Object.entries(raw)) {
      const entry = isRecord(value) ? value : { argv: value };
      const argv = entry.argv;
      const valid = CHECK_ID.test(id) && Array.isArray(argv) && argv.length > 0 &&
        argv.every((part) => typeof part === "string" && part.length > 0);
      if (!valid) {
        this.warnings.push(`${this.source}: ${path}.${id} must map a [A-Za-z0-9_.:-] id to a non-empty string argv; skipped`);
        continue;
      }
      const timeoutMs = entry.timeoutMs;
      const command: CheckCommand = { argv: [...(argv as string[])] };
      if (typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 1_000) command.timeoutMs = timeoutMs;
      else if (timeoutMs !== undefined) this.warnings.push(`${this.source}: ${path}.${id}.timeoutMs must be an integer ≥ 1000; ignored`);
      commands[id] = command;
    }
    return commands;
  }
}

/** Validate a parsed config object. Invalid fields fall back to defaults with a warning. */
export function parseConfig(raw: unknown, source = CONFIG_FILE): { config: ProfilesConfig; warnings: string[] } {
  const config = defaultConfig();
  const read = new Reader(source);
  if (raw === undefined) return { config, warnings: [] };
  if (!isRecord(raw)) {
    read.warn("the file must contain a JSON object");
    return { config, warnings: read.warnings };
  }

  const advisor = read.section(raw, "advisor", "");
  const a = config.advisor;
  a.model = read.model(advisor, "model", "advisor.");
  a.thinking = read.thinking(advisor, "thinking", "advisor.") ?? a.thinking;
  a.maxOutputTokens = read.int(advisor, "maxOutputTokens", "advisor.", a.maxOutputTokens, 256, 1_000_000);
  a.maxCallsPerTurn = read.int(advisor, "maxCallsPerTurn", "advisor.", a.maxCallsPerTurn, 1, 100);
  a.maxCallsPerSession = read.int(advisor, "maxCallsPerSession", "advisor.", a.maxCallsPerSession, 0, 1_000);
  a.maxRetries = read.int(advisor, "maxRetries", "advisor.", a.maxRetries, 0, 5);
  a.nudgeAfterFailures = read.int(advisor, "nudgeAfterFailures", "advisor.", a.nudgeAfterFailures, 0, 20);
  a.timeoutMs = read.int(advisor, "timeoutMs", "advisor.", a.timeoutMs, 1_000, 86_400_000);
  a.contextChars = read.int(advisor, "contextChars", "advisor.", a.contextChars, 0, 1_000_000);

  const orchestrator = read.section(raw, "orchestrator", "");
  const coordinator = read.section(orchestrator, "coordinator", "orchestrator.");
  const c = config.orchestrator.coordinator;
  c.model = read.model(coordinator, "defaultModel", "orchestrator.coordinator.");
  c.thinking = read.thinking(coordinator, "thinking", "orchestrator.coordinator.");
  c.cacheWarm = read.bool(coordinator, "cacheWarm", "orchestrator.coordinator.", c.cacheWarm);
  c.cacheWarmTtlSec = read.int(coordinator, "cacheWarmTtlSec", "orchestrator.coordinator.", c.cacheWarmTtlSec, 30, 3_600);
  c.cacheWarmMaxActiveSec = read.int(coordinator, "cacheWarmMaxActiveSec", "orchestrator.coordinator.", c.cacheWarmMaxActiveSec, 0, 86_400);
  const allowed = coordinator.allowedTools;
  if (Array.isArray(allowed) && allowed.every((name) => typeof name === "string" && name.length > 0)) {
    c.allowedTools = [...new Set(allowed as string[])];
  } else if (allowed !== undefined) {
    read.warn("orchestrator.coordinator.allowedTools must be an array of tool names");
  }

  const executor = read.section(orchestrator, "executor", "orchestrator.");
  const e = config.orchestrator.executor;
  e.model = read.model(executor, "model", "orchestrator.executor.");
  e.thinking = read.thinking(executor, "thinking", "orchestrator.executor.") ?? e.thinking;
  e.codemode = read.optionalBool(executor, "codemode", "orchestrator.executor.");
  e.maxTurns = read.int(executor, "maxTurns", "orchestrator.executor.", e.maxTurns, 0, 1_000);
  e.timeoutMs = read.int(executor, "timeoutMs", "orchestrator.executor.", e.timeoutMs, 0, 86_400_000);
  e.idleTimeoutMs = read.int(executor, "idleTimeoutMs", "orchestrator.executor.", e.idleTimeoutMs, 0, 86_400_000);
  e.maxParallel = read.int(executor, "maxParallel", "orchestrator.executor.", e.maxParallel, 1, 16);
  e.persistSession = read.bool(executor, "persistSession", "orchestrator.executor.", e.persistSession);

  const verification = read.section(raw, "verification", "");
  const v = config.verification;
  if (verification.gitContext === "off" || verification.gitContext === "auto") v.gitContext = verification.gitContext;
  else if (verification.gitContext !== undefined) read.warn('verification.gitContext must be "off" or "auto"');
  v.defaultTimeoutMs = read.int(verification, "defaultTimeoutMs", "verification.", v.defaultTimeoutMs, 1_000, 86_400_000);
  v.maxOutputChars = read.int(verification, "maxOutputChars", "verification.", v.maxOutputChars, 200, 1_000_000);
  v.commands = read.commands(verification.commands, "verification.commands");

  // Executors no longer have a run budget; say so instead of silently ignoring it.
  if (raw.budget !== undefined) read.warn("budget is no longer used: executors are bounded by orchestrator.executor.maxTurns and timeoutMs; remove it");
  return { config, warnings: read.warnings };
}

function readJson(path: string): { raw?: unknown; error?: string } {
  if (!existsSync(path)) return {};
  try {
    return { raw: JSON.parse(readFileSync(path, "utf8")) };
  } catch (error) {
    return { error: `${path}: ${error instanceof Error ? error.message : String(error)}; using defaults` };
  }
}

/** Mirror Pi's agent dir: PI_CODING_AGENT_DIR, else ~/.pi/agent. */
export function defaultAgentDir(env: NodeJS.ProcessEnv = process.env): string {
  const dir = env.PI_CODING_AGENT_DIR;
  if (dir) return dir === "~" ? homedir() : dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
  return join(homedir(), ".pi", "agent");
}

export function loadConfig(agentDir: string): { config: ProfilesConfig; warnings: string[]; path: string } {
  const primary = join(agentDir, "profiles", "config.json");
  const legacy = join(agentDir, LEGACY_CONFIG_FILE);
  const active = existsSync(primary) ? primary : existsSync(legacy) ? legacy : primary;
  const { raw, error } = readJson(active);
  if (error) return { config: defaultConfig(), warnings: [error], path: primary };
  return { ...parseConfig(raw, active), path: primary };
}

/**
 * Whether executor subagents enable `codemode`. An explicit boolean in
 * `orchestrator.executor.codemode` always wins; otherwise inherit from
 * `<agentDir>/settings.json`'s `defaultTools` (`"+codemode"` or `"codemode"`).
 */
export function resolveExecutorCodemode(configured: boolean | undefined, agentDir: string): boolean {
  if (configured !== undefined) return configured;
  const { raw } = readJson(join(agentDir, "settings.json"));
  if (!isRecord(raw) || !Array.isArray(raw.defaultTools)) return false;
  let enabled = false;
  for (const entry of raw.defaultTools) {
    if (entry === "+codemode" || entry === "codemode") enabled = true;
    else if (entry === "-codemode") enabled = false;
  }
  return enabled;
}

/**
 * Verification commands are executable. Detected and project-defined commands
 * come from the repository, so they load only once the user trusted the
 * project; user config applies everywhere. Later sources override earlier ids:
 * detected, then user config, then the project's own file.
 */
export function resolveCheckCommands(
  config: ProfilesConfig, cwd: string, trusted: boolean,
): { commands: Record<string, CheckCommand>; warnings: string[] } {
  const commands: Record<string, CheckCommand> = trusted ? detectChecks(cwd) : {};
  Object.assign(commands, config.verification.commands);
  const path = join(cwd, ".pi", PROJECT_CONFIG_FILE);
  if (!trusted || !existsSync(path)) return { commands, warnings: [] };
  const { raw, error } = readJson(path);
  if (error) return { commands, warnings: [error] };
  const read = new Reader(path);
  const verification = isRecord(raw) && isRecord(raw.verification) ? raw.verification : {};
  Object.assign(commands, read.commands(verification.commands, "verification.commands"));
  return { commands, warnings: read.warnings };
}
