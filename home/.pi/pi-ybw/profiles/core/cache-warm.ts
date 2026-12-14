/**
 * Shared prompt-cache warming controller (used by `pi`, `pi-advisor`, and `pi-orchestrator`).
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
 * - Runs a resilient fallback watchdog that:
 *   1. Within the 30m idle window (`< 1,800,000ms`), rescues silent drops or
 *      14s `refreshDeadlineMissed` stops even when `!hasActiveExecutors()`.
 *   2. Beyond 30m, continues warming only while `hasActiveExecutors()` is true,
 *      up to `maxActiveSec` (default `5400s` = `1h30m`).
 *   3. Preserves `tools` and `systemPrompt` in the replayed `TranscriptContext`.
 *   4. Performs a fast single retry (`10_000ms`) if a fallback warm errors.
 *   5. Tracks a 30-entry ring buffer of warm pings for `/context`.
 * - Exposes `/warm [on|off|status]` to toggle at any time during a session.
 */
import {
  getCacheWarmingDelayMs,
  getCacheWarmingRequestOptions,
  getCurrentTools,
  getPromptCacheTtlMs,
  isCacheWarmingReplayable,
  normalizeContext,
  type Context,
  type Model,
  type SimpleStreamOptions,
  type SystemMessage,
  type Tool,
} from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";

export const DEFAULT_CACHE_WARM_TTL_SEC = 300;
export const DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC = 5_400;
export const BUILTIN_IDLE_CAP_MS = 30 * 60_000;
export const DEFAULT_FALLBACK_RETRY_DELAY_MS = 10_000;
export const RTT_COMPENSATION_THRESHOLD_MS = 10_000;
export const MIN_RESCHEDULE_DELAY_MS = 30_000;
export const MAX_WARM_HISTORY = 30;
export const CACHE_WARM_CONTROLLER_SYMBOL = Symbol.for("pi.ybw.cacheWarmController");

const CACHE_WARM_PROBE_CHANNEL = "pi.ybw.cacheWarm.probe";
const MISSING = Symbol("missing-prompt-cache");

export interface CacheWarmModel {
  promptCache?: {
    short?: number;
    long?: number;
  };
}

export type CacheWarmPingSource = "builtin" | "fallback" | "retry";
export type CacheWarmPingStatus = "hit" | "miss" | "error" | "stopped";

export interface CacheWarmPing {
  timestamp: string;
  source: CacheWarmPingSource;
  status: CacheWarmPingStatus;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  note?: string;
}

export interface CacheWarmSnapshot {
  enabled: boolean;
  ttlSec: number;
  refreshSec: number;
  maxActiveSec: number;
  nextWarmAt?: number;
  lastWarmAt?: number;
  stopReason?: string;
  history: CacheWarmPing[];
}

export interface CacheWarmOptions {
  /** Logical extension owner (e.g. "cache-warm", "orchestrator") to distinguish co-loaded extensions from /reload. */
  owner?: string;
  enabled: () => boolean;
  ttlSec: () => number;
  /** Max elapsed time (seconds) to keep cache warm while executors are active; 0 disables >30m extension. Default 5400 (1h30m). */
  maxActiveSec?: () => number;
  /** Whether any executor is currently active (queued, running, or checking). */
  hasActiveExecutors?: () => boolean;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
  /** Optional override for fallback refresh interval (ms) in tests. */
  fallbackDelayMs?: number;
  /** Optional override for grace buffer after Pi's built-in warmer stops (ms) in tests. */
  fallbackBufferMs?: number;
  /** Optional override for fast retry delay after a fallback warm error (ms). */
  fallbackRetryDelayMs?: number;
}

export interface CacheWarmController {
  readonly runtimeKey: object;
  readonly owners: Set<string>;
  isEnabled(): boolean;
  ttlSec(): number;
  maxActiveSec(): number;
  describe(): string;
  snapshot(): CacheWarmSnapshot;
  configure(next: Partial<CacheWarmOptions>): void;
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
  getEntries?: () => readonly unknown[];
  capturedAt: number;
}

function latestPersistedWarmAt(getEntries: (() => readonly unknown[]) | undefined): number | undefined {
  if (typeof getEntries !== "function") return undefined;
  let entries: readonly unknown[];
  try {
    entries = getEntries();
  } catch {
    return undefined;
  }
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i] as { type?: string; kind?: string; timestamp?: string; note?: string } | undefined;
    if (!entry || entry.type !== "usage" || entry.kind !== "cache_warm") continue;
    if (entry.note === "fallback" || entry.note === "fallback retry") continue;
    const ts = typeof entry.timestamp === "string" ? Date.parse(entry.timestamp) : Number.NaN;
    if (Number.isFinite(ts)) return ts;
  }
  return undefined;
}

export function getSharedCacheWarmController(): CacheWarmController | undefined {
  return (globalThis as Record<symbol, CacheWarmController | undefined>)[CACHE_WARM_CONTROLLER_SYMBOL];
}

export function setSharedCacheWarmController(controller: CacheWarmController | undefined): void {
  const g = globalThis as Record<symbol, CacheWarmController | undefined>;
  if (controller) g[CACHE_WARM_CONTROLLER_SYMBOL] = controller;
  else delete g[CACHE_WARM_CONTROLLER_SYMBOL];
}

function probeSharedBus(pi: ExtensionAPI): CacheWarmController | undefined {
  const events = (pi as { events?: { emit?: (channel: string, data: unknown) => void } }).events;
  if (typeof events?.emit !== "function") return undefined;
  try {
    const token: { hit?: CacheWarmController } = {};
    events.emit(CACHE_WARM_PROBE_CHANNEL, token);
    return token.hit;
  } catch {
    return undefined;
  }
}

export function ensureSharedCacheWarm(
  pi: ExtensionAPI,
  options: CacheWarmOptions,
): CacheWarmController {
  const runtimeKey: object = (pi as { events?: object }).events ?? pi;
  const probed = probeSharedBus(pi);
  const existing = probed ?? getSharedCacheWarmController();
  const sameRuntime = existing !== undefined && (existing === probed || existing.runtimeKey === runtimeKey);
  const owner = options.owner;
  if (existing && sameRuntime && (!owner || !existing.owners.has(owner))) {
    if (owner) existing.owners.add(owner);
    existing.configure(options);
    return existing;
  }
  if (existing) {
    existing.dispose();
  }
  const controller = installOrchestratorCacheWarm(pi, options);
  setSharedCacheWarmController(controller);
  return controller;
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

function resolveActiveTools(pi: ExtensionAPI, hiddenDeclarations: ReadonlySet<string>): Tool[] {
  if (typeof pi.getAllTools !== "function" || typeof pi.getActiveTools !== "function") return [];
  try {
    const active = new Set(pi.getActiveTools());
    return pi
      .getAllTools()
      .filter((t) => active.has(t.name) && !hiddenDeclarations.has(t.name))
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.parameters as Tool["parameters"],
      }));
  } catch {
    return [];
  }
}

function resolveHiddenDeclarations(
  pi: ExtensionAPI,
  capturedHiddenTools: ReadonlySet<string> | undefined,
): Set<string> {
  if (capturedHiddenTools && capturedHiddenTools.size > 0) {
    return new Set(capturedHiddenTools);
  }
  const hidden = new Set<string>();
  try {
    const settings = typeof pi.getSettings === "function" ? (pi.getSettings() as { codemode?: { mode?: string } } | undefined) : undefined;
    if (
      settings?.codemode?.mode === "only" &&
      typeof pi.getActiveTools === "function" &&
      typeof pi.getAllTools === "function" &&
      pi.getActiveTools().includes("codemode")
    ) {
      for (const tool of pi.getAllTools()) {
        if ((tool as { exposure?: string }).exposure === "direct") {
          hidden.add(tool.name);
        }
      }
    }
  } catch {
    // Ignore if tool metadata is unavailable.
  }
  return hidden;
}

function stripHiddenToolDeclarations<T extends { role?: string; toolsAdded?: Array<{ name: string }>; toolsRemoved?: Array<{ name: string }> }>(
  messages: T[],
  hidden: ReadonlySet<string>,
): T[] {
  if (hidden.size === 0) return messages;
  return messages.map((message) => {
    if (message.role !== "system" || (!message.toolsAdded && !message.toolsRemoved)) {
      return message;
    }
    const { toolsAdded, toolsRemoved, ...rest } = message;
    const added = toolsAdded?.filter((tool) => !hidden.has(tool.name)) ?? [];
    const removed = toolsRemoved?.filter((tool) => !hidden.has(tool.name)) ?? [];
    return {
      ...rest,
      ...(added.length > 0 ? { toolsAdded: added } : {}),
      ...(removed.length > 0 ? { toolsRemoved: removed } : {}),
    } as T;
  });
}

function buildReplayContext(
  eventMessages: Parameters<typeof convertToLlm>[0],
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  hiddenDeclarations: ReadonlySet<string>,
  forcedSystemPrompt?: string,
): Context {
  let projected = stripHiddenToolDeclarations(eventMessages, hiddenDeclarations);
  if (forcedSystemPrompt !== undefined && forcedSystemPrompt.length > 0) {
    const firstSystem = projected.find((m) => (m as { role?: string }).role === "system") as
      | (SystemMessage & { toolsAdded?: Tool[] })
      | undefined;
    const currentTools = getCurrentTools(convertToLlm(projected));
    const head: SystemMessage = {
      role: "system",
      content: forcedSystemPrompt,
      ...(currentTools.length > 0 ? { toolsAdded: currentTools } : {}),
      timestamp: firstSystem?.timestamp ?? Date.now(),
    };
    projected = [head as (typeof projected)[number], ...projected.filter((m) => (m as { role?: string }).role !== "system")];
  }
  const llmMessages = convertToLlm(projected);
  const existingTools = getCurrentTools(llmMessages);
  if (existingTools.length > 0) {
    return normalizeContext({ messages: llmMessages });
  }
  const activeTools = resolveActiveTools(pi, hiddenDeclarations);
  if (llmMessages[0]?.role === "system") {
    if (activeTools.length > 0) {
      const head = { ...(llmMessages[0] as SystemMessage), toolsAdded: activeTools };
      return normalizeContext({ messages: [head, ...llmMessages.slice(1)] });
    }
    return normalizeContext({ messages: llmMessages });
  }
  const systemPrompt = typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
  return normalizeContext({
    ...(systemPrompt ? { systemPrompt } : {}),
    messages: llmMessages,
    ...(activeTools.length > 0 ? { tools: activeTools } : {}),
  });
}

export function installOrchestratorCacheWarm(
  pi: ExtensionAPI,
  initialOptions: CacheWarmOptions,
): CacheWarmController {
  let opts: CacheWarmOptions = { ...initialOptions };
  let override: boolean | undefined;
  let disposed = false;
  let captured: CapturedWarmRequest | undefined;
  let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
  let nextWarmAt: number | undefined;
  let lastWarmAt: number | undefined;
  let lastBuiltinDecisionAt: number | undefined;
  let lastFallbackStartAt: number | undefined;
  let lastFallbackWarmAt: number | undefined;
  let stopReason: string | undefined;
  let inFlightController: AbortController | undefined;
  let capturedHiddenTools: Set<string> | undefined;
  let capturedForcedSystemPrompt: string | undefined;
  const originals: PromptCacheOriginals = new WeakMap();
  const patched = new Set<CacheWarmModel>();
  const history: CacheWarmPing[] = [];

  const now = (): number => (opts.now ? opts.now() : Date.now());
  const isEnabled = (): boolean => override ?? opts.enabled();
  const ttlSec = (): number => opts.ttlSec() || DEFAULT_CACHE_WARM_TTL_SEC;
  const maxActiveSec = (): number => {
    if (!opts.maxActiveSec) return DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC;
    const raw = opts.maxActiveSec();
    return Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : DEFAULT_CACHE_WARM_MAX_ACTIVE_SEC;
  };
  const retryDelayMs = (): number => opts.fallbackRetryDelayMs ?? DEFAULT_FALLBACK_RETRY_DELAY_MS;

  const pushHistory = (ping: CacheWarmPing): void => {
    history.push(ping);
    if (history.length > MAX_WARM_HISTORY) {
      history.splice(0, history.length - MAX_WARM_HISTORY);
    }
  };

  const describe = (): string => {
    if (!isEnabled()) return "off";
    const ttl = ttlSec();
    const cap = maxActiveSec();
    const capText = cap > 0 ? `, active cap ${formatTtl(cap)}` : "";
    return `on (${formatTtl(ttl)} TTL, ~${formatTtl(refreshDelaySec(ttl))} refresh${capText})`;
  };

  const snapshot = (): CacheWarmSnapshot => {
    const ttl = ttlSec();
    return {
      enabled: isEnabled(),
      ttlSec: ttl,
      refreshSec: refreshDelaySec(ttl),
      maxActiveSec: maxActiveSec(),
      ...(nextWarmAt !== undefined ? { nextWarmAt } : {}),
      ...(lastWarmAt !== undefined ? { lastWarmAt } : {}),
      ...(stopReason ? { stopReason } : {}),
      history: history.slice(),
    };
  };

  const allowedWindowMs = (): number => {
    const hasActive = opts.hasActiveExecutors ? opts.hasActiveExecutors() : false;
    if (!hasActive) return BUILTIN_IDLE_CAP_MS;
    const capMs = maxActiveSec() * 1000;
    return capMs > 0 ? Math.max(BUILTIN_IDLE_CAP_MS, capMs) : BUILTIN_IDLE_CAP_MS;
  };

  const canWarmAt = (req: CapturedWarmRequest, atMs: number): boolean => {
    const elapsed = atMs - req.capturedAt;
    if (elapsed < BUILTIN_IDLE_CAP_MS) return true;
    if (!opts.hasActiveExecutors || !opts.hasActiveExecutors()) return false;
    const capMs = maxActiveSec() * 1000;
    return capMs > 0 && elapsed < capMs;
  };

  const cancelFallback = (): void => {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    nextWarmAt = undefined;
    if (inFlightController) {
      inFlightController.abort();
      inFlightController = undefined;
    }
  };

  const computeFallbackTimings = (req: CapturedWarmRequest): { delayMs: number; bufferMs: number } | undefined => {
    const ttlMs = getPromptCacheTtlMs(req.model, req.options) ?? ttlSec() * 1000;
    const delayMs = opts.fallbackDelayMs ?? getCacheWarmingDelayMs(ttlMs);
    if (!delayMs || delayMs <= 0) return undefined;
    const marginMs = Math.max(0, ttlMs - delayMs);
    const defaultBufferMs = Math.min(
      Math.max(15_000, Math.floor(marginMs * 0.55)),
      Math.max(2_000, marginMs - 8_000),
    );
    const bufferMs = opts.fallbackBufferMs ?? defaultBufferMs;
    return { delayMs, bufferMs };
  };

  const scheduleFallback = (withBuffer: boolean, customWaitMs?: number, isRetry = false, postBuffer = false): void => {
    if (fallbackTimer !== undefined) {
      clearTimeout(fallbackTimer);
      fallbackTimer = undefined;
    }
    nextWarmAt = undefined;
    if (disposed || !isEnabled() || !captured) return;

    const currentNow = now();
    const windowMs = allowedWindowMs();
    const remainingMs = captured.capturedAt + windowMs - currentNow;
    if (remainingMs <= 0) {
      stopReason = opts.hasActiveExecutors?.() ? "active cap reached" : "30m idle cap reached";
      return;
    }

    let waitMs: number;
    if (customWaitMs !== undefined) {
      waitMs = Math.max(1, customWaitMs);
    } else {
      const timings = computeFallbackTimings(captured);
      if (!timings) return;
      waitMs = withBuffer ? timings.delayMs + timings.bufferMs : timings.delayMs;
    }

    if (waitMs >= remainingMs) {
      stopReason = opts.hasActiveExecutors?.() ? "active cap reached" : "30m idle cap reached";
      return;
    }

    stopReason = undefined;
    nextWarmAt = currentNow + waitMs;
    fallbackTimer = setTimeout(() => {
      fallbackTimer = undefined;
      nextWarmAt = undefined;
      void runFallbackWarm(isRetry, postBuffer);
    }, waitMs);
    fallbackTimer.unref?.();
  };

  const runFallbackWarm = async (isRetry = false, postBuffer = false): Promise<void> => {
    const req = captured;
    if (disposed || !isEnabled() || !req) return;
    if (!canWarmAt(req, now())) {
      stopReason = opts.hasActiveExecutors?.() ? "active cap reached" : "30m idle cap reached";
      return;
    }
    if (!isCacheWarmingReplayable(req.model, req.options)) {
      stopReason = "request not replayable";
      return;
    }
    if (!postBuffer && lastBuiltinDecisionAt !== undefined) {
      const persistedWarmAt = latestPersistedWarmAt(req.getEntries);
      if (persistedWarmAt !== undefined && persistedWarmAt > lastBuiltinDecisionAt) {
        const rttMs = persistedWarmAt - lastBuiltinDecisionAt;
        lastWarmAt = lastWarmAt !== undefined ? Math.max(lastWarmAt, persistedWarmAt) : persistedWarmAt;
        if (rttMs <= RTT_COMPENSATION_THRESHOLD_MS) {
          const timings = computeFallbackTimings(req);
          if (timings) {
            const remainingWaitMs = persistedWarmAt + timings.delayMs + timings.bufferMs - now();
            if (remainingWaitMs > 0) {
              scheduleFallback(true, remainingWaitMs, isRetry, true);
              return;
            }
          }
        }
      }
    }
    if (inFlightController) return;

    const controller = new AbortController();
    inFlightController = controller;
    const thisWarmStartAt = now();
    lastFallbackStartAt = thisWarmStartAt;
    lastBuiltinDecisionAt = undefined;
    const source: CacheWarmPingSource = isRetry ? "retry" : "fallback";
    let errored = false;
    try {
      const stream = req.streamSimple(
        req.model,
        req.context,
        getCacheWarmingRequestOptions(req.options, controller.signal),
      );
      const message = await stream.result();
      if (controller.signal.aborted || disposed) return;

      if (message && (message.stopReason === "error" || message.stopReason === "aborted")) {
        if (message.stopReason === "error") {
          errored = true;
          pushHistory({
            timestamp: new Date(now()).toISOString(),
            source,
            status: "error",
            cacheRead: message.usage?.cacheRead ?? 0,
            cacheWrite: message.usage?.cacheWrite ?? 0,
            cost: message.usage?.cost?.total ?? 0,
            note: message.errorMessage ?? "fallback error",
          });
        }
      } else {
        const usage = message?.usage;
        const cacheRead = usage?.cacheRead ?? 0;
        const cacheWrite = usage?.cacheWrite ?? 0;
        const cost = usage?.cost?.total ?? 0;
        const status: CacheWarmPingStatus = cacheWrite > 0 && cacheRead === 0 ? "miss" : "hit";
        const note = isRetry ? "fallback retry" : "fallback";
        lastWarmAt = now();
        lastFallbackWarmAt = lastWarmAt;
        pushHistory({
          timestamp: new Date(lastWarmAt).toISOString(),
          source,
          status,
          cacheRead,
          cacheWrite,
          cost,
          note,
        });
        const maybeAppendUsage = (pi as ExtensionAPI & { appendUsage?: (entry: unknown) => void }).appendUsage;
        if (usage && typeof maybeAppendUsage === "function") {
          try {
            maybeAppendUsage({
              kind: "cache_warm",
              provider: message.provider ?? req.model.provider,
              model: (message as { responseModel?: string }).responseModel ?? message.model ?? req.model.id,
              usage,
              note,
            });
          } catch {
            // Ignore if session is not writable.
          }
        }
      }
    } catch (err) {
      if (!controller.signal.aborted && !disposed) {
        errored = true;
        pushHistory({
          timestamp: new Date(now()).toISOString(),
          source,
          status: "error",
          cacheRead: 0,
          cacheWrite: 0,
          cost: 0,
          note: err instanceof Error ? err.message : String(err),
        });
      }
    } finally {
      if (inFlightController === controller) inFlightController = undefined;
    }

    if (disposed || !isEnabled() || captured !== req || controller.signal.aborted) return;
    if (!canWarmAt(req, now())) {
      stopReason = opts.hasActiveExecutors?.() ? "active cap reached" : "30m idle cap reached";
      return;
    }
    if (errored && !isRetry) {
      scheduleFallback(false, retryDelayMs(), true, false);
    } else {
      const timings = computeFallbackTimings(req);
      const minRescheduleMs = timings && timings.delayMs >= 60_000 ? MIN_RESCHEDULE_DELAY_MS : 1;
      const nextWaitMs = timings ? Math.max(minRescheduleMs, thisWarmStartAt + timings.delayMs - now()) : undefined;
      scheduleFallback(false, nextWaitMs, false, false);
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
      stopReason = "disabled";
      return;
    }
    if (stopReason === "disabled") stopReason = undefined;
    if (model && ensureModelPromptCache(model, ttlSec(), originals)) {
      patched.add(model);
    }
  };

  const setEnabled = (next: boolean, model?: CacheWarmModel): void => {
    override = next;
    sync(model);
    if (!next) {
      pushHistory({
        timestamp: new Date(now()).toISOString(),
        source: "fallback",
        status: "stopped",
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        note: "disabled by user",
      });
    } else if (captured && !fallbackTimer && !inFlightController) {
      scheduleFallback(true);
    }
  };

  const configure = (next: Partial<CacheWarmOptions>): void => {
    opts = { ...opts, ...next };
  };

  let unsubscribeProbe: (() => void) | undefined;

  const dispose = (): void => {
    disposed = true;
    lastBuiltinDecisionAt = undefined;
    lastFallbackStartAt = undefined;
    unsubscribeProbe?.();
    unsubscribeProbe = undefined;
    cancelFallback();
    captured = undefined;
    restoreAll();
    if (getSharedCacheWarmController() === controller) {
      setSharedCacheWarmController(undefined);
    }
  };

  pi.on("session_start", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
  });
  pi.on("model_select", (_event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
    if (captured && ctx.model !== captured.model) {
      lastBuiltinDecisionAt = undefined;
      lastFallbackStartAt = undefined;
      cancelFallback();
      captured = undefined;
    }
  });
  pi.on("before_agent_start", (event, ctx) => {
    sync(ctx.model as CacheWarmModel | undefined);
    const sysOpts = (event as { systemPromptOptions?: { hiddenTools?: string[]; forceSystemPrompt?: string } })?.systemPromptOptions;
    capturedHiddenTools = sysOpts?.hiddenTools ? new Set(sysOpts.hiddenTools) : undefined;
    capturedForcedSystemPrompt = sysOpts?.forceSystemPrompt;
  });
  pi.on("agent_start", () => {
    lastBuiltinDecisionAt = undefined;
    lastFallbackStartAt = undefined;
    lastFallbackWarmAt = undefined;
    cancelFallback();
  });
  pi.on("context_with_system", (event, ctx) => {
    lastBuiltinDecisionAt = undefined;
    lastFallbackStartAt = undefined;
    lastFallbackWarmAt = undefined;
    cancelFallback();
    const model = ctx.model;
    if (!model || !ctx.modelRegistry || typeof ctx.modelRegistry.streamSimple !== "function") {
      captured = undefined;
      return;
    }
    sync(model as CacheWarmModel | undefined);
    const hiddenDeclarations = resolveHiddenDeclarations(pi, capturedHiddenTools);
    const systemPromptSnapshot = typeof ctx.getSystemPrompt === "function" ? ctx.getSystemPrompt() : undefined;
    const effectiveSystemPrompt =
      systemPromptSnapshot && systemPromptSnapshot.length > 0 ? systemPromptSnapshot : capturedForcedSystemPrompt;
    const context = buildReplayContext(event.messages, pi, ctx, hiddenDeclarations, effectiveSystemPrompt);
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
      getEntries: typeof ctx.sessionManager?.getEntries === "function" ? ctx.sessionManager.getEntries.bind(ctx.sessionManager) : undefined,
      capturedAt: now(),
    };
  });
  pi.on("agent_end", () => {
    if (!isEnabled() || !captured) return;
    captured.capturedAt = now();
    scheduleFallback(true);
  });
  pi.on("cache_warming_decision", () => {
    if (isEnabled()) {
      const delayMs = captured
        ? computeFallbackTimings(captured)?.delayMs
        : opts.fallbackDelayMs ?? getCacheWarmingDelayMs(ttlSec() * 1000);
      const recentWindowMs = delayMs !== undefined ? Math.max(1, Math.floor(delayMs * 0.85)) : 5_000;
      const recentFallbackAt = lastFallbackWarmAt ?? lastFallbackStartAt;
      // If a compensated/fallback warm already ran recently, suppress builtin's stale decision so it does not double-fire.
      if (recentFallbackAt !== undefined && now() - recentFallbackAt < recentWindowMs) {
        return { action: "stop" };
      }
      // Pi's built-in CacheWarmer is active: abort any in-flight fallback and schedule watchdog at T_decide + delayMs.
      cancelFallback();
      const decisionAt = now();
      lastBuiltinDecisionAt = decisionAt;
      lastWarmAt = decisionAt;
      scheduleFallback(false);
      return { action: "warm" };
    }
    cancelFallback();
    stopReason = "disabled";
    return { action: "stop" };
  });
  pi.on("session_shutdown", () => {
    dispose();
  });

  pi.registerCommand("warm", {
    description: "Toggle or inspect prompt cache warming (/warm [on|off|status])",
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

  const runtimeKey: object = (pi as { events?: object }).events ?? pi;
  const owners = new Set<string>(initialOptions.owner ? [initialOptions.owner] : []);

  const controller: CacheWarmController = {
    runtimeKey,
    owners,
    isEnabled,
    ttlSec,
    maxActiveSec,
    describe,
    snapshot,
    configure,
    sync,
    setEnabled,
    dispose,
  };

  const events = (pi as { events?: { on?: (channel: string, handler: (data: unknown) => void) => () => void } }).events;
  if (typeof events?.on === "function") {
    try {
      unsubscribeProbe = events.on(CACHE_WARM_PROBE_CHANNEL, (payload: unknown) => {
        if (!disposed && payload && typeof payload === "object") {
          (payload as { hit?: CacheWarmController }).hit = controller;
        }
      });
    } catch {
      // Ignore if event bus does not support subscriptions.
    }
  }

  return controller;
}
