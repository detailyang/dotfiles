import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface FooterInfo {
  /** Current directory name only, not the full path. */
  dir: string;
  branch?: string | null;
  ahead?: number;
  behind?: number;
  model?: string;
  thinking?: string;
  context?: { tokens: number | null; window: number };
  cacheHit?: number;
  statuses?: string[];
}

export type FooterRole =
  | "dir" | "branch" | "sync" | "model" | "thinking"
  | "context" | "warning" | "error" | "cache" | "status" | "separator";
export type FooterStyle = (role: FooterRole, text: string) => string;
type Token = [role: FooterRole | null, text: string];

// Each width step adds the next field. Earlier fields matter more on a phone.
const FEATURES = [
  "context", "model", "branch", "sync", "thinking", "window", "meter",
  "branchFull", "fullModel", "cache", "statuses",
] as const;
type Feature = (typeof FEATURES)[number];

const GROUP_GAP = 2;
// Keep the whole name until the name itself exceeds this budget.
const DIR_FULL = 16;
const BRANCH_SHORT = 14;
const BRANCH_FULL = 32;
const MODEL_SHORT = 20;
const MODEL_FULL = 48;
const METER_CELLS = 8;
const ELLIPSIS = "…";
const FILLED = "▰";
const EMPTY = "▱";

const width = (tokens: Token[]) => tokens.reduce((sum, [, text]) => sum + visibleWidth(text), 0);

/** Clip unstyled text without the reset codes that truncateToWidth inserts. */
function clip(text: string, max: number): string {
  if (visibleWidth(text) <= max) return text;
  return max <= 0 ? "" : sliceByColumn(text, 0, max - 1, true) + ELLIPSIS;
}

/** Drop the provider path and release date: `group/opus-4-20251101` becomes `opus-4`. */
export function shortModel(id: string): string {
  return id.slice(id.lastIndexOf("/") + 1).replace(/-(?:\d{8}|\d{4}-\d{2}-\d{2})$/, "") || id;
}

export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  return `${(count / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}

function percentOf(context: NonNullable<FooterInfo["context"]>): number | null {
  return context.tokens === null || context.window <= 0 ? null : (context.tokens / context.window) * 100;
}

/** Pi's default footer uses the same thresholds. */
function severity(percent: number): FooterRole {
  return percent > 90 ? "error" : percent > 70 ? "warning" : "context";
}

function contextTokens(context: NonNullable<FooterInfo["context"]>, withWindow: boolean): Token {
  const percent = percentOf(context);
  const text = `${percent === null ? "?" : `${Math.round(percent)}%`}${withWindow ? `/${formatTokens(context.window)}` : ""}`;
  return [percent === null ? "context" : severity(percent), text];
}

function meter(percent: number): string {
  const filled = Math.min(METER_CELLS, Math.max(0, Math.round((percent / 100) * METER_CELLS)));
  return FILLED.repeat(filled) + EMPTY.repeat(METER_CELLS - filled);
}

const has = (level: number, feature: Feature) => FEATURES.indexOf(feature) <= level;

function compose(info: FooterInfo, level: number) {
  const on = (feature: Feature) => has(level, feature);
  const branch: Token[] = [];
  if (info.branch && on("branch")) {
    branch.push(["branch", clip(info.branch, on("branchFull") ? BRANCH_FULL : BRANCH_SHORT)]);
    const sync = `${info.ahead ? `↑${info.ahead}` : ""}${info.behind ? `↓${info.behind}` : ""}`;
    if (sync && on("sync")) branch.push([null, " "], ["sync", sync]);
  }

  const groups: Token[][] = [];
  if (info.model && on("model")) {
    const model: Token[] = [["model", on("fullModel") ? clip(info.model, MODEL_FULL) : clip(shortModel(info.model), MODEL_SHORT)]];
    if (info.thinking && on("thinking")) model.push([null, " "], ["thinking", info.thinking]);
    groups.push(model);
  }
  if (info.context) {
    const percent = percentOf(info.context);
    const group: Token[] = [];
    if (percent !== null && on("meter")) group.push([severity(percent), meter(percent)], [null, " "]);
    group.push(contextTokens(info.context, on("window")));
    groups.push(group);
  }
  if (info.cacheHit !== undefined && on("cache")) groups.push([["cache", `CH ${Math.round(info.cacheHit)}%`]]);
  const right = groups.flatMap((group, index) => (index ? [["separator", " · "] as Token, ...group] : group));

  const statuses = info.statuses?.filter(Boolean) ?? [];
  const statusText = statuses.join("  ");
  const inline = statusText !== "" && on("statuses");
  if (inline) right.unshift(["status", statusText], [null, "  "]);
  return { branch, right, overflow: inline ? "" : statusText };
}

function line(left: Token[], right: Token[], total: number, style: FooterStyle): string {
  const render = (tokens: Token[]) => tokens.map(([role, text]) => (role ? style(role, text) : text)).join("");
  if (!right.length) return truncateToWidth(render(left), total, ELLIPSIS);
  const gap = Math.max(left.length ? GROUP_GAP : 0, total - width(left) - width(right));
  return truncateToWidth(render(left) + " ".repeat(gap) + render(right), total, ELLIPSIS);
}

/**
 * Render a one-line footer, plus a status line when extension statuses do not fit.
 * Fields appear in FEATURES order as width grows, so resizing never swaps one field for another.
 */
export function layoutFooter(info: FooterInfo, total: number, style: FooterStyle): string[] {
  if (total <= 0) return [];

  let chosen: { left: Token[]; right: Token[]; overflow: string } | undefined;
  for (let level = FEATURES.length - 1; level >= 1 && !chosen; level--) {
    const { branch, right, overflow } = compose(info, level);
    const fixed = width(branch) + (branch.length ? GROUP_GAP : 0) + width(right) + (right.length ? GROUP_GAP : 0);
    const room = total - fixed;
    if (room < Math.min(visibleWidth(info.dir), DIR_FULL)) continue;
    const left: Token[] = info.dir ? [["dir", clip(info.dir, room)]] : [];
    if (branch.length) left.push(...(left.length ? [[null, " ".repeat(GROUP_GAP)] as Token] : []), ...branch);
    chosen = { left, right, overflow };
  }
  // Too narrow for a location: keep the model if possible, then context alone.
  for (let level = 1; level >= 0 && !chosen; level--) {
    const { right, overflow } = compose(info, level);
    if (width(right) <= total || level === 0) chosen = { left: [], right, overflow };
  }

  const { left, right, overflow } = chosen!;
  const lines = [line(left, right, total, style)];
  if (overflow) lines.push(truncateToWidth(style("status", overflow), total, ELLIPSIS));
  return lines;
}
