export interface CacheUsageTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  assistantMessages: number;
}

export interface AssistantUsageMetric {
  sequence: number;
  activeBranchSequence?: number;
  entryId: string;
  timestamp: string;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  totalTokens: number;
  cacheHitPercent: number;
  isOnActiveBranch: boolean;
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

export interface CacheWarmSummary {
  enabled: boolean;
  ttlSec?: number;
  refreshSec?: number;
  maxActiveSec?: number;
  nextWarmAt?: number;
  lastWarmAt?: number;
  stopReason?: string;
  hitCount: number;
  missCount: number;
  errorCount: number;
  totalCost: number;
  recentPings: CacheWarmPing[];
}

export interface CacheSessionMetrics {
  allMessages: AssistantUsageMetric[];
  activeBranchMessages: AssistantUsageMetric[];
  treeTotals: CacheUsageTotals;
  activeBranchTotals: CacheUsageTotals;
  cacheWarm?: CacheWarmSummary;
}
