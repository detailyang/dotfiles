import type { Theme } from "@earendil-works/pi-coding-agent";
import type { AssistantUsageMetric, CacheSessionMetrics, CacheWarmPing, CacheWarmSummary } from "./types.ts";
import { formatInt, formatPercent, formatTotalsLine } from "./format-utils.ts";
import { computeCumulativeSeries, type CumulativeSeries } from "./cumulative.ts";
import { graphViewLabel, type GraphView } from "./view-state.ts";
import { bucketCumulativeSeries, bucketItems } from "./chart-data.ts";

// ─── Bucketing helpers ────────────────────────────────────────────────────────

export function averageHitPercent(messages: AssistantUsageMetric[]): number {
  if (messages.length === 0) return 0;
  const total = messages.reduce((sum, message) => sum + message.cacheHitPercent, 0);
  return total / messages.length;
}

export function minHitPercent(messages: AssistantUsageMetric[]): number {
  if (messages.length === 0) return 0;
  return Math.min(...messages.map((message) => message.cacheHitPercent));
}

export function maxHitPercent(messages: AssistantUsageMetric[]): number {
  if (messages.length === 0) return 0;
  return Math.max(...messages.map((message) => message.cacheHitPercent));
}

// ─── Shared chart primitives ──────────────────────────────────────────────────

/**
 * Renders a single-series 0–100% bar chart.
 * Label column is 4 chars + "│" = 5 chars wide.
 */
function renderBarChart(theme: Theme, values: number[], chartHeight: number): string[] {
  const lines: string[] = [];
  for (let row = chartHeight; row >= 1; row -= 1) {
    const threshold = (row / chartHeight) * 100;
    const label = `${String(Math.round(threshold)).padStart(3, " ")}│`;
    const body = values
      .map((v) => (v >= threshold ? theme.fg("accent", "█") : theme.fg("dim", "·")))
      .join("");
    lines.push(theme.fg("muted", label) + body);
  }
  lines.push(theme.fg("muted", `  0│${theme.fg("dim", "─".repeat(values.length))}`));
  return lines;
}

/**
 * Renders a 3-series stacked token-volume chart.
 * Label column is 3 chars + "k│" = 5 chars wide.
 * Priority (highest wins per cell): cacheRead > cacheWrite > input.
 */
function renderStackedSeriesChart(
  theme: Theme,
  seriesInput: number[],
  seriesCacheRead: number[],
  seriesCacheWrite: number[],
  chartHeight: number,
): { lines: string[]; unitTokens: number } {
  const maxVal = Math.max(...seriesInput, ...seriesCacheRead, ...seriesCacheWrite, 1);
  let unitTokens = 5000;
  if (maxVal > chartHeight * unitTokens) {
    unitTokens = Math.ceil(maxVal / chartHeight / 5000) * 5000;
  }

  const lines: string[] = [];
  for (let row = chartHeight; row >= 1; row -= 1) {
    const threshold = row * unitTokens;
    const kVal = Math.round(threshold / 1000);
    const label = `${String(kVal).padStart(3)}k│`;
    const body = seriesInput
      .map((_, i) => {
        const inp = seriesInput[i]!;
        const read = seriesCacheRead[i]!;
        const write = seriesCacheWrite[i]!;
        if (read >= threshold) return theme.fg("accent", "▒");
        if (write >= threshold) return theme.fg("warning", "░");
        if (inp >= threshold) return theme.fg("muted", "▇");
        return theme.fg("dim", "·");
      })
      .join("");
    lines.push(theme.fg("muted", label) + body);
  }
  lines.push(theme.fg("muted", `   0│${theme.fg("dim", "─".repeat(seriesInput.length))}`));
  return { lines, unitTokens };
}

function xAxisFooter(theme: Theme, bucketCount: number, totalMessages: number, indent: string): string[] {
  const countStr = String(totalMessages);
  const spacer = bucketCount > 2 ? " ".repeat(Math.max(1, bucketCount - countStr.length - 1)) : "";
  return [
    theme.fg("dim", `${indent}1`) + (bucketCount > 2 ? theme.fg("dim", `${spacer}${countStr}`) : ""),
    theme.fg("dim", `${indent}assistant-message sequence in session append order`),
  ];
}

// ─── Per-view renderers ───────────────────────────────────────────────────────

function renderPerTurnPercent(
  theme: Theme,
  messages: AssistantUsageMetric[],
  chartWidth: number,
): string[] {
  const lines: string[] = [];
  const chartHeight = 10;
  const buckets = bucketItems(messages, chartWidth);
  const values = buckets.map((bucket) => averageHitPercent(bucket));

  lines.push(...renderBarChart(theme, values, chartHeight));
  lines.push(...xAxisFooter(theme, values.length, messages.length, "   "));
  lines.push("");

  const recentCount = Math.min(8, messages.length);
  const recent = messages.slice(-recentCount);
  lines.push(theme.fg("accent", theme.bold(`Recent ${recentCount} turns`)));
  lines.push(theme.fg("dim", "* = on current active branch"));
  for (const message of recent) {
    const label = `#${String(message.sequence).padStart(2, " ")}${message.isOnActiveBranch ? "*" : " "}`;
    lines.push(
      `${theme.fg("muted", label)} ${formatPercent(message.cacheHitPercent).padStart(6, " ")}  ` +
        `in ${formatInt(message.input).padStart(6, " ")}  ` +
        `cache ${formatInt(message.cacheRead).padStart(6, " ")}  ` +
        theme.fg("dim", `${message.provider}/${message.model}`),
    );
  }
  return lines;
}

function renderCumulativePercent(
  theme: Theme,
  messages: AssistantUsageMetric[],
  chartWidth: number,
  cumSeries: CumulativeSeries,
): string[] {
  const lines: string[] = [];
  const chartHeight = 10;
  const bucketed = bucketCumulativeSeries(cumSeries, chartWidth).cumHitPercent;

  lines.push(...renderBarChart(theme, bucketed, chartHeight));
  lines.push(...xAxisFooter(theme, bucketed.length, messages.length, "   "));
  lines.push("");

  const recentCount = Math.min(8, messages.length);
  const startIdx = messages.length - recentCount;
  const recent = messages.slice(-recentCount);
  lines.push(theme.fg("accent", theme.bold(`Recent ${recentCount} turns`)));
  lines.push(theme.fg("dim", "* = on current active branch  |  values are aggregate (running) totals"));
  for (let i = 0; i < recent.length; i += 1) {
    const message = recent[i]!;
    const label = `#${String(message.sequence).padStart(2, " ")}${message.isOnActiveBranch ? "*" : " "}`;
    const hitPct = cumSeries.cumHitPercent[startIdx + i]!;
    const cInput = cumSeries.cumInput[startIdx + i]!;
    const cRead = cumSeries.cumCacheRead[startIdx + i]!;
    lines.push(
      `${theme.fg("muted", label)} ${formatPercent(hitPct).padStart(6, " ")}  ` +
        `aggIn ${formatInt(cInput).padStart(7, " ")}  ` +
        `aggHit ${formatInt(cRead).padStart(7, " ")}  ` +
        theme.fg("dim", `${message.provider}/${message.model}`),
    );
  }
  return lines;
}

function renderCumulativeTotal(
  theme: Theme,
  messages: AssistantUsageMetric[],
  chartWidth: number,
  cumSeries: CumulativeSeries,
): string[] {
  const lines: string[] = [];
  const chartHeight = 10;
  const bucketedSeries = bucketCumulativeSeries(cumSeries, chartWidth);

  const { lines: chartLines, unitTokens } = renderStackedSeriesChart(
    theme,
    bucketedSeries.cumInput,
    bucketedSeries.cumCacheRead,
    bucketedSeries.cumCacheWrite,
    chartHeight,
  );
  lines.push(...chartLines);
  lines.push(...xAxisFooter(theme, bucketedSeries.cumInput.length, messages.length, "     "));
  lines.push("");

  // Legend
  lines.push(
    theme.fg("muted", "▇") +
      theme.fg("dim", " input (uncached)   ") +
      theme.fg("warning", "░") +
      theme.fg("dim", " cache write   ") +
      theme.fg("accent", "▒") +
      theme.fg("dim", " cache read (hit)   ") +
      theme.fg("dim", `1 row = ${formatInt(unitTokens)} tokens`),
  );
  lines.push("");

  const recentCount = Math.min(8, messages.length);
  const startIdx = messages.length - recentCount;
  const recent = messages.slice(-recentCount);
  lines.push(theme.fg("accent", theme.bold(`Recent ${recentCount} turns`)));
  lines.push(theme.fg("dim", "* = on current active branch  |  values are aggregate (running) totals"));
  for (let i = 0; i < recent.length; i += 1) {
    const message = recent[i]!;
    const label = `#${String(message.sequence).padStart(2, " ")}${message.isOnActiveBranch ? "*" : " "}`;
    lines.push(
      `${theme.fg("muted", label)} ` +
        `aggIn ${formatInt(cumSeries.cumInput[startIdx + i]!).padStart(7, " ")}  ` +
        `aggWrite ${formatInt(cumSeries.cumCacheWrite[startIdx + i]!).padStart(7, " ")}  ` +
        `aggHit ${formatInt(cumSeries.cumCacheRead[startIdx + i]!).padStart(7, " ")}  ` +
        theme.fg("dim", `${message.provider}/${message.model}`),
    );
  }
  return lines;
}

// ─── Cache Warm formatters ────────────────────────────────────────────────────

function formatWarmDuration(seconds: number): string {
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

function formatClockTime(ts: string | number): string {
  const date = new Date(ts);
  if (Number.isNaN(date.getTime())) return "--:--:--";
  return date.toTimeString().slice(0, 8);
}

function formatWarmStatusLine(theme: Theme, warm: CacheWarmSummary, nowMs: number): string {
  const stateLabel = warm.enabled ? theme.fg("accent", "on") : theme.fg("warning", "off");
  const configParts: string[] = [];
  if (warm.enabled && warm.ttlSec !== undefined) {
    configParts.push(`${formatWarmDuration(warm.ttlSec)} TTL`);
    if (warm.refreshSec !== undefined) {
      configParts.push(`~${formatWarmDuration(warm.refreshSec)} refresh`);
    }
    if (warm.maxActiveSec !== undefined && warm.maxActiveSec > 0) {
      configParts.push(`cap ${formatWarmDuration(warm.maxActiveSec)}`);
    }
  }
  const counts = `${formatInt(warm.hitCount)} hit${warm.hitCount === 1 ? "" : "s"}` +
    (warm.missCount > 0 ? `, ${formatInt(warm.missCount)} miss` : "") +
    (warm.errorCount > 0 ? `, ${formatInt(warm.errorCount)} err` : "");

  const timing = warm.nextWarmAt !== undefined
    ? `next in ${formatWarmDuration(Math.max(0, (warm.nextWarmAt - nowMs) / 1000))}`
    : warm.stopReason
      ? `stopped: ${warm.stopReason}`
      : warm.lastWarmAt !== undefined
        ? `last ${formatClockTime(warm.lastWarmAt)}`
        : "waiting for turn";

  const parts = [
    `Cache Warm: ${stateLabel}${configParts.length > 0 ? ` (${configParts.join(", ")})` : ""}`,
    counts,
    timing,
  ];
  return parts.join(" • ");
}

function formatWarmPingLine(theme: Theme, ping: CacheWarmPing): string {
  const time = theme.fg("dim", formatClockTime(ping.timestamp));
  const source = ping.source.padEnd(8, " ");
  const statusBadge =
    ping.status === "hit"
      ? theme.fg("accent", "hit ")
      : ping.status === "miss"
        ? theme.fg("warning", "miss")
        : ping.status === "error"
          ? theme.fg("error", "err ")
          : theme.fg("dim", "stop");

  const tokens =
    ping.status === "error" || ping.status === "stopped"
      ? theme.fg("dim", ping.note ?? ping.status)
      : `read ${formatInt(ping.cacheRead).padStart(7, " ")}  write ${formatInt(ping.cacheWrite).padStart(6, " ")}`;

  return `  ${time}  ${theme.fg("muted", source)}  ${statusBadge}  ${tokens}`;
}

function renderWarmCompactSummary(theme: Theme, warm: CacheWarmSummary, nowMs: number): string[] {
  const lines: string[] = [formatWarmStatusLine(theme, warm, nowMs)];
  const recent = warm.recentPings.slice(-5);
  for (const ping of recent) {
    lines.push(formatWarmPingLine(theme, ping));
  }
  return lines;
}

function renderWarmFullView(theme: Theme, warm: CacheWarmSummary, nowMs: number): string[] {
  const lines: string[] = [];
  lines.push(formatWarmStatusLine(theme, warm, nowMs));
  lines.push(
    [
      `Hits: ${formatInt(warm.hitCount)}`,
      `Misses: ${formatInt(warm.missCount)}`,
      `Errors: ${formatInt(warm.errorCount)}`,
      `Warm cost: $${warm.totalCost.toFixed(4)}`,
      `Press w to toggle`,
    ].join(" • "),
  );
  lines.push("");

  if (warm.recentPings.length === 0) {
    lines.push(theme.fg("dim", "No cache warm pings recorded yet in this session."));
    return lines;
  }

  lines.push(theme.fg("accent", theme.bold(`Recent warm pings (${warm.recentPings.length})`)));
  for (const ping of warm.recentPings) {
    const costText = ping.cost > 0 ? theme.fg("dim", `  $${ping.cost.toFixed(4)}`) : "";
    lines.push(`${formatWarmPingLine(theme, ping)}${costText}`);
  }
  return lines;
}

// ─── Public entry point ───────────────────────────────────────────────────────

export function renderGraphBody(
  theme: Theme,
  metrics: CacheSessionMetrics,
  width: number,
  view: GraphView = "per-turn",
  nowMs: number = Date.now(),
): string[] {
  const messages = metrics.allMessages;
  const lines: string[] = [];

  lines.push(theme.fg("accent", theme.bold(`Cache hit trend (whole session timeline) — ${graphViewLabel(view)}`)));

  switch (view) {
    case "per-turn":
      lines.push(theme.fg("dim", "Per-turn cache hit % = cacheRead / (input + cacheRead + cacheWrite)"));
      break;
    case "cumulative-percent":
      lines.push(theme.fg("dim", "Aggregate hit % = aggCacheRead / (aggInput + aggCacheRead + aggCacheWrite)"));
      break;
    case "cumulative-total":
      lines.push(theme.fg("dim", "Aggregate (cumulative) token volumes: input  ░ cacheWrite  ▒ cacheRead"));
      break;
    case "warm":
      lines.push(theme.fg("dim", "Prompt cache keep-alive status, schedule, and recent warm pings (w to toggle)"));
      break;
  }

  lines.push("");
  lines.push(formatTotalsLine("Active branch", metrics.activeBranchTotals));
  lines.push(formatTotalsLine("Whole tree", metrics.treeTotals));
  lines.push("");

  const warmSummary: CacheWarmSummary = metrics.cacheWarm ?? {
    enabled: false,
    hitCount: 0,
    missCount: 0,
    errorCount: 0,
    totalCost: 0,
    recentPings: [],
  };

  if (view === "warm") {
    lines.push(...renderWarmFullView(theme, warmSummary, nowMs));
    return lines;
  }

  lines.push(...renderWarmCompactSummary(theme, warmSummary, nowMs));
  lines.push("");

  if (messages.length === 0) {
    lines.push(
      theme.fg("warning", "No assistant messages with usage data are available yet in this session."),
    );
    return lines;
  }

  // Summary stats line
  if (view === "per-turn") {
    const latest = messages[messages.length - 1]!;
    lines.push(
      [
        `Latest: ${formatPercent(latest.cacheHitPercent)}`,
        `Min: ${formatPercent(minHitPercent(messages))}`,
        `Max: ${formatPercent(maxHitPercent(messages))}`,
        `Turns: ${formatInt(messages.length)}`,
      ].join(" • "),
    );
  } else if (view === "cumulative-percent") {
    lines.push(`Turns: ${formatInt(messages.length)}`);
  } else {
    lines.push(`Turns: ${formatInt(messages.length)}`);
  }
  lines.push("");

  const chartWidth = Math.max(10, width - 8);

  // Compute cumulative series once for the two cumulative views
  const cumSeries =
    view !== "per-turn" ? computeCumulativeSeries(messages) : null;

  switch (view) {
    case "per-turn":
      lines.push(...renderPerTurnPercent(theme, messages, chartWidth));
      break;
    case "cumulative-percent":
      lines.push(...renderCumulativePercent(theme, messages, chartWidth, cumSeries!));
      break;
    case "cumulative-total":
      lines.push(...renderCumulativeTotal(theme, messages, chartWidth, cumSeries!));
      break;
  }

  return lines;
}
