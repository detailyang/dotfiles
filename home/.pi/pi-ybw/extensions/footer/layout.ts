import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { sliceByColumn, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";

export interface FooterInfo {
  /** Already styled text drawn before the directory, such as a state dot. */
  icon?: string;
  /** Active profile name (`"advisor"` | `"orchestrator"`), if any. */
  profile?: string;
  /** Current directory name only, not the full path. */
  dir: string;
  branch?: string | null;
  model?: string;
  thinking?: string;
  context?: { tokens: number | null; window: number };
  cacheHit?: number;
  statuses?: string[];
}

export type FooterRole =
  | "dir" | "branch" | "model" | "thinking"
  | "accent" | "mdLink"
  | "success" | "warning" | "error" | "muted" | "status" | "separator";
export type FooterStyle = (role: FooterRole, text: string) => string;
type Token = [role: FooterRole | null, text: string];

const COLORS: Record<Exclude<FooterRole, "thinking" | "dir" | "model">, ThemeColor> = {
  branch: "mdLink",
  accent: "accent",
  mdLink: "mdLink",
  success: "success",
  warning: "warning",
  error: "error",
  muted: "muted",
  status: "muted",
  separator: "dim",
};

/** Role colors for the footer segments. */
export function footerStyle(theme: Theme, thinking?: ThinkingLevel): FooterStyle {
  return (role, text) => {
    if (role === "thinking") return theme.getThinkingBorderColor(thinking ?? "off")(text);
    if (role === "dir") return theme.bold(theme.fg("accent", text));
    if (role === "model") return theme.bold(theme.fg("text", text));
    return theme.fg(COLORS[role], text);
  };
}

// Each width step adds the next field. Earlier fields matter more on a phone.
const FEATURES = [
  "context", "model", "branch", "thinking", "window",
  "branchFull", "fullModel", "cache",
] as const;
type Feature = (typeof FEATURES)[number];

const GROUP_GAP = 2;
const LEFT_GAP = 1;
// Keep the whole name until the name itself exceeds this budget.
const DIR_FULL = 16;
const BRANCH_SHORT = 14;
const BRANCH_FULL = 32;
const MODEL_SHORT = 20;
const MODEL_FULL = 48;
const ELLIPSIS = "…";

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
  return percent > 90 ? "error" : percent > 70 ? "warning" : "success";
}

function contextTokens(context: NonNullable<FooterInfo["context"]>, withWindow: boolean): Token {
  const percent = percentOf(context);
  const text = `${percent === null ? "?" : `${Math.round(percent)}%`}${withWindow ? `/${formatTokens(context.window)}` : ""}`;
  return [percent === null ? "muted" : severity(percent), text];
}

const has = (level: number, feature: Feature) => FEATURES.indexOf(feature) <= level;

function compose(info: FooterInfo, level: number) {
  const on = (feature: Feature) => has(level, feature);
  const branch: Token[] = [];
  if (info.branch && on("branch")) {
    const name = clip(info.branch, on("branchFull") ? BRANCH_FULL : BRANCH_SHORT);
    branch.push(["separator", "("], ["branch", name], ["separator", ")"]);
  }

  const groups: Token[][] = [];
  if (info.model && on("model")) {
    const model: Token[] = [["model", on("fullModel") ? clip(info.model, MODEL_FULL) : clip(shortModel(info.model), MODEL_SHORT)]];
    if (info.thinking && on("thinking")) model.push([null, " "], ["thinking", info.thinking]);
    groups.push(model);
  }
  if (info.context) groups.push([contextTokens(info.context, on("window"))]);
  if (info.cacheHit !== undefined && on("cache")) {
    const hit = Math.round(info.cacheHit);
    groups.push([[hit >= 90 ? "success" : "muted", `${hit}%`]]);
  }
  const right = groups.flatMap((group, index) => (index ? [["separator", " · "] as Token, ...group] : group));
  return { branch, right };
}

/** Put the icon first, with a gap only when something follows it. */
function withIcon(icon: Token[], body: Token[]): Token[] {
  if (!icon.length) return body;
  return body.length ? [...icon, [null, " ".repeat(LEFT_GAP)], ...body] : [...icon];
}

function line(left: Token[], right: Token[], total: number, style: FooterStyle): string {
  const render = (tokens: Token[]) => tokens.map(([role, text]) => (role ? style(role, text) : text)).join("");
  if (!right.length) return truncateToWidth(render(left), total, ELLIPSIS);
  const gap = Math.max(left.length ? GROUP_GAP : 0, total - width(left) - width(right));
  return truncateToWidth(render(left) + " ".repeat(gap) + render(right), total, ELLIPSIS);
}

/**
 * Render the footer line, plus one status line when any extension status exists.
 * An icon shares the first line, so a single state dot does not add a line.
 * The status line is independent of width, so resizing never changes the footer height.
 * Fields appear in FEATURES order as width grows, so resizing never swaps one field for another.
 */
export function layoutFooter(info: FooterInfo, total: number, style: FooterStyle): string[] {
  if (total <= 0) return [];

  const icon: Token[] = info.icon ? [[null, info.icon]] : [];
  const iconWidth = width(icon);
  const iconGap = icon.length ? LEFT_GAP : 0;

  let chosen: { left: Token[]; right: Token[] } | undefined;
  for (let level = FEATURES.length - 1; level >= 1 && !chosen; level--) {
    const { branch, right } = compose(info, level);
    const fixed = width(branch) + (branch.length ? LEFT_GAP : 0) + width(right) + (right.length ? GROUP_GAP : 0);
    const room = total - fixed - iconWidth - iconGap;
    if (room < Math.min(visibleWidth(info.dir), DIR_FULL)) continue;
    const body: Token[] = info.dir ? [["dir", clip(info.dir, room)]] : [];
    if (branch.length) body.push(...(body.length ? [[null, " ".repeat(LEFT_GAP)] as Token] : []), ...branch);
    chosen = { left: withIcon(icon, body), right };
  }
  // Too narrow for a location: keep the model if possible, then context alone.
  for (let level = 1; level >= 0 && !chosen; level--) {
    const { right } = compose(info, level);
    if (iconWidth + iconGap + width(right) <= total || level === 0) chosen = { left: withIcon(icon, []), right };
  }

  const { left, right } = chosen!;
  const lines = [line(left, right, total, style)];
  const statusText = (info.statuses ?? []).filter(Boolean).join("  ");
  if (statusText) lines.push(truncateToWidth(style("status", statusText), total, ELLIPSIS));
  return lines;
}

function renderTokens(tokens: Token[], style: FooterStyle): string {
  return tokens.map(([role, text]) => (role ? style(role, text) : text)).join("");
}

function profileIconToken(profile?: string): Token {
  const key = profile?.trim().toLowerCase();
  if (key === "advisor" || key === "pi-advisor") return ["mdLink", "✦"];
  if (key === "orchestrator" || key === "pi-orchestrator") return ["accent", "❖"];
  return ["muted", "π"];
}

const BORDER_THINKING: Record<string, string> = {
  minimal: "m",
  low: "L",
  medium: "M",
  high: "H",
  xhigh: "X",
};

export function shortThinking(thinking?: string): string | undefined {
  if (!thinking || thinking === "off") return undefined;
  return BORDER_THINKING[thinking] ?? thinking;
}

function composeBorderRight(info: FooterInfo, level: number): Token[] {
  const on = (feature: Feature) => has(level, feature);
  const icon = profileIconToken(info.profile);
  const groups: Token[][] = [];
  if (info.model && on("model")) {
    const model: Token[] = [
      icon,
      [null, " "],
      ["model", on("fullModel") ? clip(info.model, MODEL_FULL) : clip(shortModel(info.model), MODEL_SHORT)],
    ];
    const thinking = shortThinking(info.thinking);
    if (thinking && on("thinking")) {
      model.push(["separator", "["], ["thinking", thinking], ["separator", "]"]);
    }
    groups.push(model);
  }
  if (info.context) {
    const ctx = contextTokens(info.context, on("window"));
    groups.push(groups.length ? [ctx] : [icon, [null, " "], ctx]);
  }
  if (info.cacheHit !== undefined && on("cache")) {
    const hit = Math.round(info.cacheHit);
    const cache: Token = [hit >= 90 ? "success" : "muted", `${hit}%`];
    groups.push(groups.length ? [cache] : [icon, [null, " "], cache]);
  }
  if (!groups.length) return [icon];
  return groups.flatMap((group, index) => (index ? [["separator", " · "] as Token, ...group] : group));
}

/**
 * Format the profile icon + model + compact thinking + context + cache segment
 * for embedding in the editor's top border right side, degrading gracefully down
 * to 64-col mobile.
 */
export function formatBorderModel(info: FooterInfo, maxWidth: number, style: FooterStyle): string {
  if (maxWidth <= 0) return "";
  for (let level = FEATURES.length - 1; level >= 0; level--) {
    const right = composeBorderRight(info, level);
    if (width(right) <= maxWidth) return renderTokens(right, style);
  }
  const right = composeBorderRight(info, 0);
  return truncateToWidth(renderTokens(right, style), maxWidth, ELLIPSIS);
}

/**
 * Format `dir (branch)` for embedding in the editor's bottom border right side.
 */
export function formatBorderLocation(info: FooterInfo, maxWidth: number, style: FooterStyle): string {
  if (maxWidth <= 0) return "";
  for (const branchLimit of [BRANCH_FULL, BRANCH_SHORT, 0]) {
    const branch: Token[] = info.branch && branchLimit > 0
      ? [["separator", "("], ["branch", clip(info.branch, branchLimit)], ["separator", ")"]]
      : [];
    const dirTokens: Token[] = info.dir ? [["dir", clip(info.dir, DIR_FULL)]] : [];
    const loc: Token[] = [
      ...dirTokens,
      ...(dirTokens.length && branch.length ? [[null, " "] as Token] : []),
      ...branch,
    ];
    if (loc.length && width(loc) <= maxWidth) return renderTokens(loc, style);
  }
  return info.dir ? truncateToWidth(style("dir", info.dir), maxWidth, ELLIPSIS) : "";
}

/**
 * Format optional multiline overflow indicator (`↓ N more`) and extension
 * statuses (e.g. `Tasks 2/4`, `1/3 calls`) for the editor's bottom border left side.
 */
export function formatBorderStatuses(
  statuses: readonly string[] | undefined,
  maxWidth: number,
  style: FooterStyle,
  overflow?: string,
): string {
  if (maxWidth <= 0) return "";
  const items = (statuses ?? []).filter(Boolean);
  const parts: string[] = [];
  if (overflow) parts.push(overflow);
  for (const item of items) parts.push(style("status", item));
  if (!parts.length) return "";
  return truncateToWidth(parts.join(style("separator", " · ")), maxWidth, ELLIPSIS);
}

/**
 * Embed optional left and right styled segments inside a horizontal rule:
 * `── <left> ────────── <right> ──`
 */
export function renderRuleWithSegments(
  total: number,
  borderColor: (s: string) => string,
  left = "",
  right = "",
): string {
  if (total <= 0) return "";
  const lw = visibleWidth(left);
  const rw = visibleWidth(right);
  if (lw === 0 && rw === 0) return borderColor("─".repeat(total));
  if (lw > 0 && rw === 0) {
    if (total >= lw + 5) return borderColor("── ") + left + borderColor(` ${"─".repeat(total - lw - 4)}`);
    return truncateToWidth(left, total, ELLIPSIS);
  }
  if (lw === 0 && rw > 0) {
    if (total >= rw + 5) return borderColor(`${"─".repeat(total - rw - 4)} `) + right + borderColor(" ──");
    return truncateToWidth(right, total, ELLIPSIS);
  }
  // Both left and right: `── <left> <fill> <right> ──`
  const fixed = 3 + lw + 1 + 1 + rw + 3; // "── " + left + " " + fill + " " + right + " ──"
  if (total >= fixed + 1) {
    const fill = total - fixed;
    return borderColor("── ") + left + borderColor(` ${"─".repeat(fill)} `) + right + borderColor(" ──");
  }
  // Tight fit without outer dashes
  const tight = lw + 2 + rw;
  if (total >= tight) {
    const gap = total - lw - rw;
    return left + borderColor("─".repeat(gap)) + right;
  }
  return renderRuleWithSegments(total, borderColor, left, "");
}
