/**
 * Responsive footer: directory and branch on the left, model and usage on the right.
 *
 *   dotfiles  main ↑2↓1     Advisor · waiting  opus xhigh · ▰▰▰▱▱▱▱▱ 42%/356k · CH 87%
 *   pi-ybw  main ↑2↓1                                  opus xhigh · 42%
 *
 * `/footer` switches between this footer and Pi's default until the next reload.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { readDivergence } from "./git.ts";
import { layoutFooter, type FooterInfo, type FooterRole, type FooterStyle } from "./layout.ts";

interface Snapshot {
  dir: string;
  model?: string;
  thinking?: ThinkingLevel;
  context?: FooterInfo["context"];
  cacheHit?: number;
}

const COLORS: Record<Exclude<FooterRole, "thinking" | "dir" | "model">, ThemeColor> = {
  branch: "muted",
  sync: "accent",
  context: "dim",
  warning: "warning",
  error: "error",
  cache: "dim",
  status: "muted",
  separator: "dim",
};

/** Cache-hit rate of the latest assistant response, like Pi's footer. */
function cacheHitRate(ctx: ExtensionContext): number | undefined {
  let rate: number | undefined;
  for (const entry of ctx.sessionManager.getEntries()) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    const usage = entry.message.usage;
    const prompt = usage.input + usage.cacheRead + usage.cacheWrite;
    if (prompt > 0) rate = (usage.cacheRead / prompt) * 100;
  }
  return rate;
}

function sanitize(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export default function footer(pi: ExtensionAPI) {
  let enabled = true;
  let cwd = process.cwd();
  let snapshot: Snapshot = { dir: basename(cwd) || cwd };
  let divergence: { ahead: number; behind: number } | undefined;
  let gitRequest = 0;
  let mounted: { requestRender(): void; branch(): string | null } | undefined;

  function refreshGit(): void {
    const request = ++gitRequest;
    if (!mounted?.branch()) {
      divergence = undefined;
      return;
    }
    void readDivergence(cwd).then((result) => {
      if (request !== gitRequest || !mounted) return;
      divergence = result;
      mounted.requestRender();
    });
  }

  function update(ctx: ExtensionContext): void {
    if (ctx.cwd !== cwd) divergence = undefined;
    cwd = ctx.cwd;
    const usage = ctx.getContextUsage();
    const thinking = ctx.model?.reasoning ? pi.getThinkingLevel() : undefined;
    snapshot = {
      dir: basename(cwd) || cwd,
      model: ctx.model?.id,
      thinking: thinking === "off" ? undefined : thinking,
      context: usage ? { tokens: usage.tokens, window: usage.contextWindow } : undefined,
      cacheHit: cacheHitRate(ctx),
    };
    refreshGit();
    mounted?.requestRender();
  }

  function install(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    if (!enabled) {
      ctx.ui.setFooter(undefined);
      return;
    }
    ctx.ui.setFooter((tui, theme: Theme, footerData) => {
      const self = { requestRender: () => tui.requestRender(), branch: () => footerData.getGitBranch() };
      mounted = self;
      const unsubscribe = footerData.onBranchChange(() => {
        divergence = undefined;
        refreshGit();
        tui.requestRender();
      });
      refreshGit();
      const style: FooterStyle = (role, text) => {
        if (role === "thinking") return theme.getThinkingBorderColor(snapshot.thinking ?? "off")(text);
        if (role === "dir" || role === "model") return theme.bold(theme.fg("text", text));
        return theme.fg(COLORS[role], text);
      };
      return {
        render(width: number): string[] {
          const statuses = [...footerData.getExtensionStatuses()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([, text]) => sanitize(text))
            .filter(Boolean);
          return layoutFooter({ ...snapshot, ...divergence, branch: footerData.getGitBranch(), statuses }, width, style);
        },
        invalidate() {},
        dispose() {
          unsubscribe();
          if (mounted === self) mounted = undefined;
        },
      };
    });
  }

  pi.on("session_start", (_event, ctx) => {
    update(ctx);
    install(ctx);
  });
  // Pi has no generic state event; these cover cwd, model, thinking, usage, and branch navigation.
  const onChange = (_event: unknown, ctx: ExtensionContext) => {
    if (ctx.mode === "tui") update(ctx);
  };
  pi.on("input", onChange);
  pi.on("turn_end", onChange);
  pi.on("agent_settled", onChange);
  pi.on("model_select", onChange);
  pi.on("thinking_level_select", onChange);
  pi.on("session_compact", onChange);
  pi.on("session_tree", onChange);

  pi.registerCommand("footer", {
    description: "Switch between the compact footer and Pi's default footer",
    handler: async (_args, ctx) => {
      enabled = !enabled;
      update(ctx);
      install(ctx);
    },
  });
}
