/**
 * Usage of model calls a profile makes outside the main agent loop.
 *
 * Pi 1.8 records it with `pi.appendUsage()`. Pi 1.7 has no such API, but it
 * counts `usage` on a tool result in the session totals, so the tool returns
 * the sum there instead. Never both: that would bill the same tokens twice.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";

type UsageRecord = { kind: string; provider: string; model: string; usage: Usage; note?: string };
type AppendUsage = (record: UsageRecord) => void;

export function emptyUsage(): Usage {
  return {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

export function addUsage(total: Usage, next: Partial<Usage> | undefined): Usage {
  if (!next) return total;
  total.input += next.input ?? 0;
  total.output += next.output ?? 0;
  total.cacheRead += next.cacheRead ?? 0;
  total.cacheWrite += next.cacheWrite ?? 0;
  total.totalTokens += next.totalTokens ??
    (next.input ?? 0) + (next.output ?? 0) + (next.cacheRead ?? 0) + (next.cacheWrite ?? 0);
  if (next.reasoning !== undefined) total.reasoning = (total.reasoning ?? 0) + next.reasoning;
  const cost = next.cost;
  if (cost) {
    total.cost.input += cost.input ?? 0;
    total.cost.output += cost.output ?? 0;
    total.cost.cacheRead += cost.cacheRead ?? 0;
    total.cost.cacheWrite += cost.cacheWrite ?? 0;
    total.cost.total += cost.total ?? 0;
  }
  return total;
}

/** Sums usage per model across the responses of one consultation or delegation. */
export class UsageLedger {
  private readonly byModel = new Map<string, { provider: string; model: string; usage: Usage }>();

  add(message: { provider?: string; model?: string; usage?: Partial<Usage> } | undefined): void {
    if (!message?.usage || !message.provider || !message.model) return;
    const key = `${message.provider}/${message.model}`;
    let entry = this.byModel.get(key);
    if (!entry) {
      entry = { provider: message.provider, model: message.model, usage: emptyUsage() };
      this.byModel.set(key, entry);
    }
    addUsage(entry.usage, message.usage);
  }

  entries(): Array<{ provider: string; model: string; usage: Usage }> {
    return [...this.byModel.values()];
  }

  total(): Usage {
    return this.entries().reduce((sum, entry) => addUsage(sum, entry.usage), emptyUsage());
  }
}

export function hasAppendUsage(pi: ExtensionAPI): boolean {
  return typeof (pi as unknown as { appendUsage?: unknown }).appendUsage === "function";
}

/**
 * Record the ledger with the host. Returns the usage the tool result must
 * carry: undefined when Pi recorded it (or there is none).
 */
export function settleUsage(pi: ExtensionAPI, ledger: UsageLedger, kind: string, note?: string): Usage | undefined {
  const entries = ledger.entries().filter((entry) => entry.usage.totalTokens > 0 || entry.usage.cost.total > 0);
  if (entries.length === 0) return undefined;
  if (hasAppendUsage(pi)) {
    const append = (pi as unknown as { appendUsage: AppendUsage }).appendUsage;
    let recorded = 0;
    try {
      for (const entry of entries) {
        append({ kind, provider: entry.provider, model: entry.model, usage: entry.usage, note });
        recorded += 1;
      }
      return undefined;
    } catch {
      // A stale or older runtime: the tool result carries only what Pi did not record.
      return entries.slice(recorded).reduce((sum, entry) => addUsage(sum, entry.usage), emptyUsage());
    }
  }
  return ledger.total();
}

export function formatUsage(usage: Usage): string {
  const tokens = usage.totalTokens >= 10_000 ? `${Math.round(usage.totalTokens / 1000)}k` : String(usage.totalTokens);
  return usage.cost.total > 0 ? `${tokens} tokens, $${usage.cost.total.toFixed(4)}` : `${tokens} tokens`;
}
