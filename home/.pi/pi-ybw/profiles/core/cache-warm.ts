/**
 * Orchestrator prompt-cache warming controller.
 *
 * Reuses Pi's native `CacheWarmer` so refresh requests replay the exact
 * `{ model, context, options }` captured on the last real request (100% prefix
 * match, automatic context-change cancellation, 60m streaming / 30m idle safety
 * ceilings):
 * - Injects an in-memory `promptCache.short` TTL onto models that do not declare
 *   one (recorded in a WeakMap and cleanly restored on `/warm off`; never touches
 *   existing `promptCache.short` or `models.json` on disk).
 * - Overrides `cache_warming_decision` to `{ action: "warm" }` while enabled
 *   (bypassing `cost === 0` and idle continuation thresholds) or `{ action: "stop" }`
 *   when disabled.
 * - Exposes `/warm [on|off|status]` to toggle at any time during a session.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const DEFAULT_CACHE_WARM_TTL_SEC = 300;
const MISSING = Symbol("missing-prompt-cache");

export interface CacheWarmModel {
  promptCache?: {
    short?: number;
    long?: number;
  };
}

export interface CacheWarmOptions {
  enabled: () => boolean;
  ttlSec: () => number;
}

export interface CacheWarmController {
  isEnabled(): boolean;
  ttlSec(): number;
  describe(): string;
  sync(model?: CacheWarmModel): void;
  setEnabled(next: boolean, model?: CacheWarmModel): void;
}

export type PromptCacheOriginals = WeakMap<object, CacheWarmModel["promptCache"] | typeof MISSING>;

/** Format seconds cleanly: `300` -> `5m`, `270` -> `4m30s`, `45` -> `45s`. */
export function formatTtl(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  if (sec < 60) return `${sec}s`;
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return rem === 0 ? `${min}m` : `${min}m${rem}s`;
}

/** Mirrors Pi's `getCacheWarmingDelayMs`: 90% of TTL while keeping ≥10s margin. */
export function refreshDelaySec(ttlSec: number): number {
  return Math.max(1, Math.floor(Math.min(ttlSec * 0.9, ttlSec - 10)));
}

/**
 * Ensure `model.promptCache.short` is populated in memory when missing.
 * Never overwrites a model that already declares `promptCache.short`.
 */
export function ensureModelPromptCache(
  model: CacheWarmModel | undefined,
  ttlSec: number,
  originals: PromptCacheOriginals,
): boolean {
  if (!model || typeof model !== "object") return false;
  if (originals.has(model)) {
    const orig = originals.get(model);
    const base = orig === MISSING ? undefined : orig;
    model.promptCache = { ...base, short: ttlSec };
    return true;
  }
  if (model.promptCache?.short !== undefined) return false;
  originals.set(model, model.promptCache === undefined ? MISSING : { ...model.promptCache });
  model.promptCache = { ...model.promptCache, short: ttlSec };
  return true;
}

/** Restore any in-memory `promptCache` patch previously applied to `model`. */
export function restoreModelPromptCache(
  model: CacheWarmModel | undefined,
  originals: PromptCacheOriginals,
): boolean {
  if (!model || typeof model !== "object" || !originals.has(model)) return false;
  const orig = originals.get(model);
  if (orig === MISSING) delete model.promptCache;
  else model.promptCache = orig;
  originals.delete(model);
  return true;
}

export function installOrchestratorCacheWarm(
  pi: ExtensionAPI,
  options: CacheWarmOptions,
): CacheWarmController {
  let override: boolean | undefined;
  let warmCount = 0;
  const originals: PromptCacheOriginals = new WeakMap();
  const patched = new Set<CacheWarmModel>();

  const isEnabled = (): boolean => override ?? options.enabled();
  const ttlSec = (): number => options.ttlSec() || DEFAULT_CACHE_WARM_TTL_SEC;

  const describe = (): string => {
    if (!isEnabled()) return "off";
    const ttl = ttlSec();
    return `on (${formatTtl(ttl)} TTL, ~${formatTtl(refreshDelaySec(ttl))} refresh)`;
  };

  const restoreAll = (extra?: CacheWarmModel): void => {
    for (const m of patched) restoreModelPromptCache(m, originals);
    patched.clear();
    if (extra) restoreModelPromptCache(extra, originals);
  };

  const sync = (model?: CacheWarmModel): void => {
    if (!isEnabled()) {
      restoreAll(model);
      return;
    }
    if (model && ensureModelPromptCache(model, ttlSec(), originals)) {
      patched.add(model);
    }
  };

  const setEnabled = (next: boolean, model?: CacheWarmModel): void => {
    override = next;
    sync(model);
  };

  pi.on("session_start", (_event, ctx) => {
    warmCount = 0;
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("model_select", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("before_agent_start", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("cache_warming_decision", (_event, ctx) => {
    if (!isEnabled()) return { action: "stop" };
    warmCount += 1;
    const modelName = ctx.model?.name?.trim() || ctx.model?.id || "model";
    ctx.ui?.notify?.(`Cache warm #${warmCount} (${modelName})`, "info");
    return { action: "warm" };
  });

  pi.registerCommand("warm", {
    description: "Toggle or inspect orchestrator prompt cache warming (/warm [on|off|status])",
    handler: async (args, ctx) => {
      const sub = args.trim().toLowerCase();
      const model = ctx.model as CacheWarmModel | undefined;
      if (sub === "" || sub === "toggle") {
        setEnabled(!isEnabled(), model);
        ctx.ui.notify(`Cache warming: ${describe()}`, "info");
        return;
      }
      if (sub === "on") {
        setEnabled(true, model);
        ctx.ui.notify(`Cache warming: ${describe()}`, "info");
        return;
      }
      if (sub === "off") {
        setEnabled(false, model);
        ctx.ui.notify(`Cache warming: ${describe()}`, "info");
        return;
      }
      if (sub === "status") {
        ctx.ui.notify(`Cache warming: ${describe()}`, "info");
        return;
      }
      ctx.ui.notify("Usage: /warm [on|off|status]", "warning");
    },
  });

  return { isEnabled, ttlSec, describe, sync, setEnabled };
}
