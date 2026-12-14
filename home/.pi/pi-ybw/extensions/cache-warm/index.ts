import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ensureSharedCacheWarm, type CacheWarmController } from "../../profiles/core/cache-warm.ts";
import { defaultAgentDir, loadConfig } from "../../profiles/core/config.ts";

export default function cacheWarmExtension(
  pi: ExtensionAPI,
  options: { agentDir?: string } = {},
): CacheWarmController {
  const agentDir = options.agentDir ?? defaultAgentDir();
  const { config } = loadConfig(agentDir);
  return ensureSharedCacheWarm(pi, {
    owner: "cache-warm",
    enabled: () => config.orchestrator.coordinator.cacheWarm,
    ttlSec: () => config.orchestrator.coordinator.cacheWarmTtlSec,
    maxActiveSec: () => config.orchestrator.coordinator.cacheWarmMaxActiveSec,
  });
}
