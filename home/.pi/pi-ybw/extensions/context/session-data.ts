import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { computeCacheHitPercent, emptyTotals, addToTotals } from "./cache-math.ts";
import type {
  AssistantUsageMetric,
  CacheSessionMetrics,
  CacheWarmPing,
  CacheWarmPingSource,
  CacheWarmPingStatus,
  CacheWarmSnapshot,
  CacheWarmSummary,
} from "./types.ts";

const MAX_RECENT_WARM_PINGS = 30;

interface PersistedCacheWarmUsageEntry {
  type: "usage";
  kind: "cache_warm";
  timestamp: string;
  usage?: {
    cacheRead?: number;
    cacheWrite?: number;
    cost?: { total?: number };
  };
  note?: string;
}

function isAssistantMessageEntry(entry: SessionEntry): entry is Extract<SessionEntry, { type: "message" }> & {
  message: AssistantMessage;
} {
  return entry.type === "message" && entry.message.role === "assistant";
}

function isCacheWarmUsageEntry(entry: SessionEntry): entry is SessionEntry & PersistedCacheWarmUsageEntry {
  const raw = entry as unknown as { type?: string; kind?: string };
  return raw.type === "usage" && raw.kind === "cache_warm";
}

function inferPingSource(note?: string): CacheWarmPingSource {
  if (note === "fallback retry") return "retry";
  if (note === "fallback") return "fallback";
  return "builtin";
}

function inferPingStatus(cacheRead: number, cacheWrite: number): CacheWarmPingStatus {
  return cacheWrite > 0 && cacheRead === 0 ? "miss" : "hit";
}

function parseTimestampMs(ts: string): number {
  const parsed = Date.parse(ts);
  return Number.isFinite(parsed) ? parsed : 0;
}

function mergeWarmPings(persisted: CacheWarmPing[], live: CacheWarmPing[]): CacheWarmPing[] {
  const merged: CacheWarmPing[] = [...live];
  for (const item of persisted) {
    const itemMs = parseTimestampMs(item.timestamp);
    const duplicate = merged.some((existing) => {
      if (existing.source !== item.source || existing.status !== item.status) return false;
      if (existing.cacheRead !== item.cacheRead || existing.cacheWrite !== item.cacheWrite) return false;
      return Math.abs(parseTimestampMs(existing.timestamp) - itemMs) <= 2_000;
    });
    if (!duplicate) merged.push(item);
  }
  merged.sort((a, b) => parseTimestampMs(a.timestamp) - parseTimestampMs(b.timestamp));
  return merged.slice(-MAX_RECENT_WARM_PINGS);
}

type SessionReader = Pick<SessionManager, "getEntries" | "getBranch">;

export function collectCacheSessionMetrics(
  sessionManager: SessionReader,
  liveWarmSnapshot?: CacheWarmSnapshot,
): CacheSessionMetrics {
  const allEntries = sessionManager.getEntries();
  const activeBranchIds = new Set(sessionManager.getBranch().map((entry) => entry.id));

  const treeTotals = emptyTotals();
  const activeBranchTotals = emptyTotals();
  const allMessages: AssistantUsageMetric[] = [];
  const activeBranchMessages: AssistantUsageMetric[] = [];
  const persistedPings: CacheWarmPing[] = [];

  let sequence = 0;
  let activeBranchSequence = 0;

  for (const entry of allEntries) {
    if (isCacheWarmUsageEntry(entry)) {
      const cacheRead = entry.usage?.cacheRead ?? 0;
      const cacheWrite = entry.usage?.cacheWrite ?? 0;
      const cost = entry.usage?.cost?.total ?? 0;
      persistedPings.push({
        timestamp: entry.timestamp,
        source: inferPingSource(entry.note),
        status: inferPingStatus(cacheRead, cacheWrite),
        cacheRead,
        cacheWrite,
        cost,
        ...(entry.note ? { note: entry.note } : {}),
      });
      continue;
    }

    if (!isAssistantMessageEntry(entry)) continue;

    sequence += 1;

    const metric: AssistantUsageMetric = {
      sequence,
      activeBranchSequence: undefined,
      entryId: entry.id,
      timestamp: entry.timestamp,
      provider: entry.message.provider,
      model: entry.message.model,
      input: entry.message.usage.input,
      output: entry.message.usage.output,
      cacheRead: entry.message.usage.cacheRead,
      cacheWrite: entry.message.usage.cacheWrite,
      totalTokens: entry.message.usage.totalTokens,
      cacheHitPercent: computeCacheHitPercent(
        entry.message.usage.input,
        entry.message.usage.cacheRead,
        entry.message.usage.cacheWrite,
      ),
      isOnActiveBranch: activeBranchIds.has(entry.id),
    };

    addToTotals(treeTotals, metric);
    allMessages.push(metric);

    if (metric.isOnActiveBranch) {
      activeBranchSequence += 1;
      metric.activeBranchSequence = activeBranchSequence;
      addToTotals(activeBranchTotals, metric);
      activeBranchMessages.push(metric);
    }
  }

  const recentPings = mergeWarmPings(persistedPings, liveWarmSnapshot?.history ?? []);
  let hitCount = 0;
  let missCount = 0;
  let errorCount = 0;
  let totalCost = 0;
  let latestPersistedWarmAt: number | undefined;

  for (const ping of recentPings) {
    if (ping.status === "hit") {
      hitCount += 1;
      latestPersistedWarmAt = parseTimestampMs(ping.timestamp) || latestPersistedWarmAt;
    } else if (ping.status === "miss") {
      missCount += 1;
      latestPersistedWarmAt = parseTimestampMs(ping.timestamp) || latestPersistedWarmAt;
    } else if (ping.status === "error") {
      errorCount += 1;
    }
    totalCost += ping.cost;
  }

  const cacheWarm: CacheWarmSummary = {
    enabled: liveWarmSnapshot?.enabled ?? false,
    ...(liveWarmSnapshot?.ttlSec !== undefined ? { ttlSec: liveWarmSnapshot.ttlSec } : {}),
    ...(liveWarmSnapshot?.refreshSec !== undefined ? { refreshSec: liveWarmSnapshot.refreshSec } : {}),
    ...(liveWarmSnapshot?.maxActiveSec !== undefined ? { maxActiveSec: liveWarmSnapshot.maxActiveSec } : {}),
    ...(liveWarmSnapshot?.nextWarmAt !== undefined ? { nextWarmAt: liveWarmSnapshot.nextWarmAt } : {}),
    ...(liveWarmSnapshot?.lastWarmAt !== undefined
      ? { lastWarmAt: liveWarmSnapshot.lastWarmAt }
      : latestPersistedWarmAt !== undefined
        ? { lastWarmAt: latestPersistedWarmAt }
        : {}),
    ...(liveWarmSnapshot?.stopReason ? { stopReason: liveWarmSnapshot.stopReason } : {}),
    hitCount,
    missCount,
    errorCount,
    totalCost,
    recentPings,
  };

  return {
    allMessages,
    activeBranchMessages,
    treeTotals,
    activeBranchTotals,
    cacheWarm,
  };
}
