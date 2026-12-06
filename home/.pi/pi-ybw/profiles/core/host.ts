/**
 * What both profile entries share: config, the advisor cap, the startup marker, the
 * `/profile` command, and usage settlement. Each entry registers its own tool
 * and prompt section on top.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Budget } from "./budget.ts";
import { defaultAgentDir, loadConfig, type ProfilesConfig } from "./config.ts";
import { formatUsage, settleUsage, type UsageLedger } from "./usage.ts";
import { profilesDir, PromptStore, type AgentRole, type PromptVars } from "./prompts.ts";
import type { Usage } from "@earendil-works/pi-ai";

export type ProfileName = "advisor" | "orchestrator";
export const MARKER_TYPE = "pi-profile";
const STATUS_KEY = "pi-profile";

export interface ProfileHost {
  name: ProfileName;
  config: ProfilesConfig;
  configPath: string;
  budget: Budget;
  /** The profile's agent.md prompts. */
  prompts: PromptStore;
  /** Reload pi-profiles.json in place and return any validation warnings. */
  reloadConfig(): string[];
  /** Record usage with Pi; returns the usage a tool result must carry on Pi < 1.8. */
  settle(ledger: UsageLedger, kind: string, note?: string): Usage | undefined;
}

type ProfileOptions = {
  /** Extra lines for `/profile`. */
  describe: (ctx: ExtensionContext) => string[];
  agentDir?: string;
  /** The agent.md files this profile reads, for warnings and `/profile`. */
  roles: readonly AgentRole[];
  /** Variables for `/profile prompts`. */
  vars: (role: AgentRole, ctx: ExtensionContext) => PromptVars;
  /** The prompt files; default `<agent dir>/profiles`. */
  promptsDir?: string;
  /** Called after `/profile reload` replaces `host.config`. */
  onReload?: (config: ProfilesConfig) => void;
};

function markerOf(entries: readonly unknown[]): string | undefined {
  for (const entry of entries) {
    const candidate = entry as { type?: string; customType?: string; data?: { profile?: unknown } };
    if (candidate.type === "custom" && candidate.customType === MARKER_TYPE && typeof candidate.data?.profile === "string") {
      return candidate.data.profile;
    }
  }
  return undefined;
}

export function setupProfile(pi: ExtensionAPI, name: ProfileName, options: ProfileOptions): ProfileHost {
  const agentDir = options.agentDir ?? defaultAgentDir();
  const loaded = loadConfig(agentDir);
  const warnings = loaded.warnings;
  const path = loaded.path;
  const budget = new Budget({
    maxCallsPerTurn: loaded.config.advisor.maxCallsPerTurn,
    maxCallsPerSession: loaded.config.advisor.maxCallsPerSession,
  });
  const prompts = new PromptStore(options.promptsDir ?? profilesDir(agentDir));
  /** Each prompt-file problem is reported once per process, not on every new session. */
  const warned = new Set<string>();

  const host: ProfileHost = {
    name, config: loaded.config, configPath: path, budget, prompts,
    reloadConfig: () => {
      const next = loadConfig(agentDir);
      host.config = next.config;
      budget.updateLimits({
        maxCallsPerTurn: next.config.advisor.maxCallsPerTurn,
        maxCallsPerSession: next.config.advisor.maxCallsPerSession,
      });
      options.onReload?.(next.config);
      return next.warnings;
    },
    settle: (ledger, kind, note) => settleUsage(pi, ledger, kind, note),
  };

  pi.on("session_start", (_event, ctx) => {
    for (const warning of warnings) ctx.ui.notify(`pi-${name}: ${warning}`, "warning");
    for (const problem of prompts.problems(options.roles)) {
      if (warned.has(problem)) continue;
      warned.add(problem);
      ctx.ui.notify(`pi-${name}: ${problem}`, "warning");
    }
    ctx.ui.setStatus(STATUS_KEY, name);
    const recorded = markerOf(ctx.sessionManager.getEntries());
    if (!recorded) pi.appendEntry(MARKER_TYPE, { profile: name, schema: 1 });
    else if (recorded !== name) {
      ctx.ui.notify(`This session was started by pi-${recorded}; it continues as pi-${name} and keeps its model.`, "warning");
    }
  });

  // A user prompt starts a new turn: per-turn caps start over.
  pi.on("before_agent_start", () => { budget.startRun(); });

  pi.registerCommand("profile", {
    description: `Show the pi-${name} profile, its models, limits, config, and prompt files; "/profile prompts" shows prompts, "/profile reload" reloads config`,
    handler: async (args, ctx) => {
      const sub = args.trim();
      if (sub === "prompts") {
        ctx.ui.notify(prompts.describe(options.roles, (role) => options.vars(role, ctx)), "info");
        return;
      }
      if (sub === "reload") {
        const reloadWarnings = host.reloadConfig();
        for (const warning of reloadWarnings) ctx.ui.notify(`pi-${name}: ${warning}`, "warning");
        ctx.ui.notify([
          `Reloaded ${path}.`,
          ...options.describe(ctx),
        ].join("\n"), "info");
        return;
      }
      ctx.ui.notify([
        `Profile: pi-${name} (fixed at startup)`,
        ...options.describe(ctx),
        `Config: ${path}`,
        ...options.roles.map((role) => `Prompt (${role}): ${prompts.path(role)}`),
      ].join("\n"), "info");
    },
  });

  return host;
}

export function usageLine(ledger: UsageLedger): string {
  const total = ledger.total();
  return total.totalTokens > 0 || total.cost.total > 0 ? formatUsage(total) : "";
}
