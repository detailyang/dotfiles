/**
 * What both profile entries share: config, budget, the startup marker, the
 * `/profile` command, and usage settlement. Each entry registers its own tool
 * and prompt section on top.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Budget } from "./budget.ts";
import { defaultAgentDir, loadConfig, type ProfilesConfig } from "./config.ts";
import { formatUsage, settleUsage, type UsageLedger } from "./usage.ts";
import type { Usage } from "@earendil-works/pi-ai";

export type ProfileName = "advisor" | "orchestrator";
export const MARKER_TYPE = "pi-profile";
const STATUS_KEY = "pi-profile";

export interface ProfileHost {
  name: ProfileName;
  config: ProfilesConfig;
  configPath: string;
  budget: Budget;
  /** Record usage with Pi; returns the usage a tool result must carry on Pi < 1.8. */
  settle(ledger: UsageLedger, kind: string, note?: string): Usage | undefined;
}

type ProfileOptions = {
  /** Extra lines for `/profile`. */
  describe: (ctx: ExtensionContext) => string[];
  agentDir?: string;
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
  const { config, warnings, path } = loadConfig(options.agentDir ?? defaultAgentDir());
  const budget = new Budget({
    maxCallsPerTurn: config.advisor.maxCallsPerTurn,
    maxDelegationsPerTurn: config.budget.maxDelegationsPerTurn,
    maxDurationMs: config.budget.maxDurationMs,
  });

  const host: ProfileHost = {
    name, config, configPath: path, budget,
    settle: (ledger, kind, note) => settleUsage(pi, ledger, kind, note),
  };

  pi.on("session_start", (_event, ctx) => {
    for (const warning of warnings) ctx.ui.notify(`pi-${name}: ${warning}`, "warning");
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
    description: `Show the pi-${name} profile, its models, limits, and config path`,
    handler: async (_args, ctx) => {
      ctx.ui.notify([
        `Profile: pi-${name} (fixed at startup)`,
        ...options.describe(ctx),
        `Config: ${path}`,
      ].join("\n"), "info");
    },
  });

  return host;
}

export function usageLine(ledger: UsageLedger): string {
  const total = ledger.total();
  return total.totalTokens > 0 || total.cost.total > 0 ? formatUsage(total) : "";
}
