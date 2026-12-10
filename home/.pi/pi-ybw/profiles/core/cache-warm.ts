/**
 * Orchestrator prompt-cache warming controller.
 *
 * Reuses Pi's native `CacheWarmer` during normal idle/streaming windows so
 * refresh requests replay the exact `{ model, context, options }` captured on
 * the last real request (100% prefix match, automatic context-change
 * cancellation, 60m streaming / 30m idle safety ceilings):
 * - Injects an in-memory `promptCache.short` TTL onto models that do not declare
 *   one (recorded in a WeakMap and cleanly restored on `/warm off`; never touches
 *   existing `promptCache.short` or `models.json` on disk).
 * - Overrides `cache_warming_decision` to `{ action: "warm" }` while enabled
 *   (bypassing `cost === 0` and idle continuation thresholds) or `{ action: "stop" }`
 *   when disabled.
 * - While executors are actively running, extends prompt-cache warming past Pi's
 *   built-in 30m idle cap up to `maxActiveSec` (default 1h30m = 5400s) using a
 *   silent fallback watchdog that only fires after Pi's built-in warmer stops
 *   emitting `cache_warming_decision` (zero double-firing) and replays the exact
 *   `context_with_system` prefix with `getCacheWarmingRequestOptions`
 *   (`maxTokens: 1`, `disableContinuation: true`, `maxRetries: 0`).
 * - Exposes `/warm [on|off|status]` to toggle at any time during a session.
 */
import {
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  normalizeContext,
  type Context,
  type Model,
  type SimpleStreamOptions,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const DEFAULT_CACHE_WARM_TTL_SEC = 300;
export const DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC = 5_400;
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
  /** Max elapsed time (seconds) to keep cache warm while executors are active; 0 disables fallback. Default 5400 (1h30m). */
  maxActiveSec?: () => number;
  /** Whether any executor is currently active (queued, running, or checking). */
  hasActiveExecutors?: () => boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional override for fallback refresh interval (ms) in tests. */
  fallbackDelayMs?: number;
  /** Optional override for grace buffer after Pi's built-in warmer stops (ms) in tests. */
  fallbackBufferMs?: number;
}

export interface CacheWarmController {
  isEnabled(): boolean;
  ttlSec(): number;
  maxActiveSec(): number;
  describe(): string;
  sync(model?: CacheWarmModel): void;
  setEnabled(next: boolean, model?: CacheWarmModel): void;
  dispose(): void;
}

export type PromptCacheOriginals = WeakMap<object, CacheWarmModel["promptCache"] | typeof MISSING>;

interface CapturedWarmRequest {
  model: Model<any>;
  context: Context;
  options: SimpleStreamOptions;
  streamSimple: ExtensionContext["modelRegistry"]["streamSimple"];
  capturedAt: number;
}

/** Format seconds cleanly: `5400` -> `1h30m`, `3600` -> `1h`, `300` -> `5m`, `270` -> `4m30s`, `45` -> `45s`. */
export function formatTtl(seconds: number): string {
  const sec = Math.max(0, Math.round(seconds));
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) {
    const min = Math.floor(sec / 60);
    const rem = sec % 60;
    return rem === 0 ? `${min}m` : `${min}m${rem}s`;
  }
  const hours = Math.floor(sec / 3600);
  const remMin = Math.floor((sec % 3600) / 60);
  const remSec = sec % 60;
  if (remMin === 0 && remSec === 0) return `${hours}h`;
  if (remSec === 0) return `${hours}h${remMin}m`;
  return `${hours}h${remMin}m${remSec}s`;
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
  let disposed = false;
  let captured: CapturedWarmRequest | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlightController: AbortController | undefined;
  const originals: PromptCacheOriginals = new WeakMap();
  const patched = new Set<CacheWarmModel>();

  const now = (): number => (options.now ? options.now() : Date.now());
  const isEnabled = (): boolean => override ?? options.enabled();
  const ttlSec = (): number => options.ttlSec() || DEFAULT_CACHE_WARM_TTL_SEC;
  const maxActiveSec = (): number => {
    if (!options.maxActiveSec) return DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC;
    const raw = options.maxActiveSec();
    return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC;
  };

  const describe = (): string => {
    if (!isEnabled()) return "off";
    const ttl = ttlSec();
    const cap = maxActiveSec();
    const capText = cap > 0 ? `, active cap ${formatTtl(cap)}` : "";
    return `on (${formatTtl(ttl)} TTL, ~${formatTtl(refreshDelaySec(ttl))} refresh${capText})`;
  };

  const cancelFallback = (): void => {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = undefined;
    }
  };

  const scheduleFallback = (withBuffer: boolean): void => {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    if (disposed || !isEnabled() || !captured) return;
    const capMs = maxActiveSec() * 1000;
    if (capMs <= 0) return;

    const remainingMs = captured.capturedAt + capMs - now();
    if (remainingMs <= 0) return;

    const ttlMs = getPromptCacheTtlMs(captured.model, captured.options) ?? ttlSec() * 1000;
    const delayMs = options.fallbackDelayMs ?? getCacheWarmingDelayMs(ttlMs);
    if (!delayMs || delayMs <= 0) return;

    const defaultBufferMs = Math.max(2_000, Math.min(10_000, Math.floor(Math.max(0, ttlMs - delayMs) / 3)));
    const bufferMs = options.fallbackBufferMs ?? defaultBufferMs;
    const waitMs = withBuffer ? delayMs + bufferMs : delayMs;
    if (waitMs >= remainingMs) return;

    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      void runFallbackWarm();
    }, waitMs);
    fallbackTimer.unref?.();
  };

  const runFallbackWarm = async (): Promise<void> => {
    const req = captured;
    if (disposed || !isEnabled() || !req) return;
    if (options.hasActiveExecutors && !options.hasActiveExecutors()) return;
    const capMs = maxActiveSec() * 1000;
    if (capMs <= 0 || now() - req.capturedAt >= capMs) return;
    if (!isCacheWarmingReplayable(req.model, req.options)) return;
    if (inFlightController) return;

    const controller = new AbortController();
    inFlightController = controller;
    try {
      const stream = req.streamSimple(
        req.model,
        req.context,
        getCacheWarmingRequestOptions(req.options, controller.signal),
      );
      await stream.result();
    } catch {
      // Best-effort silent keep-alive; ignore abort and transient errors.
    } finally {
      if (inFlightController === controller) inFlightController = undefined;
    }

    if (
      !disposed &&
      isEnabled() &&
      captured === req &&
      !controller.signal.aborted &&
      (!options.hasActiveExecutors || options.hasActiveExecutors())
    ) {
      scheduleFallback(false);
    }
  };

  const restoreAll = (extra?: CacheWarmModel): void => {
    for (const m of patched) restoreModelPromptCache(m, originals);
    patched.clear();
    if (extra) restoreModelPromptCache(extra, originals);
  };

  const sync = (model?: CacheWarmModel): void => {
    if (!isEnabled()) {
      cancelFallback();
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
    if (next && captured && !fallbackTimer && !inFlightController) {
      scheduleFallback(true);
    }
  };

  const dispose = (): void => {
    disposed = true;
    cancelFallback();
    captured = undefined;
    restoreAll();
  };

  pi.on("session_start", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("model_select", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
    if (captured && ctx.model !== captured.model) {
      cancelFallback();
      captured = undefined;
    }
  });
  pi.on("before_agent_start", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("agent_start", () => {
    cancelFallback();
  });
  pi.on("context_with_system", (event, ctx) => {
    cancelFallback();
    const model = ctx.model;
    if (!model || !ctx.modelRegistry || typeof ctx.modelRegistry.streamSimple !== "function") {
      captured = undefined;
      return;
    }
    sync(model as CacheWarmModel | undefined);
    const llmMessages = convertToLlm(event.messages);
    const context = normalizeContext({ messages: llmMessages });
    const thinkingLevel = typeof pi.getThinkingLevel === "function" ? pi.getThinkingLevel() : "off";
    const reasoning = thinkingLevel !== "off" ? thinkingLevel : undefined;
    const sessionId = ctx.sessionManager?.getSessionId?.();
    const settings = typeof pi.getSettings === "function" ? pi.getSettings() : undefined;
    const thinkingBudgets = settings?.thinkingBudgets;
    const requestOptions: SimpleStreamOptions = {
      ...(sessionId ? { sessionId } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(thinkingBudgets ? { thinkingBudgets } : {}),
    };
    captured = {
      model,
      context,
      options: requestOptions,
      streamSimple: ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry),
      capturedAt: now(),
    };
    scheduleFallback(true);
  });
  pi.on("cache_warming_decision", () => {
    if (isEnabled()) {
      // Pi's built-in CacheWarmer is active: push back our fallback watchdog so we never double-fire.
      scheduleFallback(true);
      return { action: "warm" };
    }
    cancelFallback();
    return { action: "stop" };
  });
  pi.on("session_shutdown", () => {
    dispose();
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

  return { isEnabled, ttlSec, maxActiveSec, describe, sync, setEnabled, dispose };
}
