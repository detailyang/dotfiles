/**
 * Responsive footer: directory and branch on the left, model and usage on the right.
 *
 *   dotfiles (main)     orchestrator  opus xhigh · ▰▰▰▱▱▱▱▱ 42%/356k · CH 87%
 *   pi-ybw (main)                     opus xhigh · 42%
 *
 * `/footer` switches between this footer and Pi's default until the next reload.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { CustomEditor, type ExtensionAPI, type ExtensionContext, type Theme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import { basename } from "node:path";
import {
  footerStyle, formatBorderLocation, formatBorderModel, formatBorderStatuses, layoutFooter, renderRuleWithSegments, type FooterInfo,
} from "./layout.ts";

interface Snapshot {
  dir: string;
  model?: string;
  thinking?: ThinkingLevel;
  context?: FooterInfo["context"];
  cacheHit?: number;
}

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

/** Trim leading/trailing plain spaces from an ANSI-styled border segment. */
function trimBorderSegment(text: string): string {
  const trimmed = text
    .replace(/^((?:\x1b\[[0-9;]*m)*) +/, "$1")
    .replace(/ +((?:\x1b\[[0-9;]*m)*)$/, "$1");
  return visibleWidth(trimmed) > 0 ? trimmed : "";
}

export default function footer(pi: ExtensionAPI) {
  let enabled = true;
  let cwd = process.cwd();
  let snapshot: Snapshot = { dir: basename(cwd) || cwd };
  let mounted: { requestRender(): void } | undefined;
  let liveFooterData: {
    getGitBranch(): string | null;
    getExtensionStatuses(): ReadonlyMap<string, string>;
  } | undefined;

  function currentInfo(): FooterInfo {
    const statuses = liveFooterData
      ? [...liveFooterData.getExtensionStatuses()]
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitize(text))
        .filter(Boolean)
      : [];
    return {
      ...snapshot,
      branch: liveFooterData?.getGitBranch() ?? null,
      statuses,
    };
  }

  function borderInfo(): FooterInfo {
    const statusMap = liveFooterData?.getExtensionStatuses();
    const rawProfile = statusMap?.get("pi-profile");
    const profile = rawProfile ? sanitize(rawProfile) : undefined;
    const statuses = statusMap
      ? [...statusMap]
        .filter(([key]) => key !== "pi-profile")
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([, text]) => sanitize(text))
        .filter(Boolean)
      : [];
    return {
      ...snapshot,
      profile,
      branch: liveFooterData?.getGitBranch() ?? null,
      statuses,
    };
  }

  function update(ctx: ExtensionContext): void {
    cwd = ctx.cwd;
    const usage = ctx.getContextUsage();
    const thinking = ctx.model?.reasoning ? pi.getThinkingLevel() : undefined;
    snapshot = {
      dir: basename(cwd) || cwd,
      model: ctx.model?.name?.trim() || ctx.model?.id,
      thinking: thinking === "off" ? undefined : thinking,
      context: usage ? { tokens: usage.tokens, window: usage.contextWindow } : undefined,
      cacheHit: cacheHitRate(ctx),
    };
    mounted?.requestRender();
  }

  function install(ctx: ExtensionContext): void {
    if (ctx.mode !== "tui") return;
    const hasEditorApi = typeof ctx.ui.setEditorComponent === "function";
    if (!enabled) {
      if (hasEditorApi) ctx.ui.setEditorComponent(undefined);
      ctx.ui.setFooter(undefined);
      return;
    }

    if (!hasEditorApi) {
      ctx.ui.setFooter((tui, theme: Theme, footerData) => {
        const self = { requestRender: () => tui.requestRender() };
        mounted = self;
        liveFooterData = footerData;
        const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
        return {
          render(width: number): string[] {
            return layoutFooter(currentInfo(), width, footerStyle(theme, snapshot.thinking));
          },
          invalidate() {},
          dispose() {
            unsubscribe();
            if (mounted === self) mounted = undefined;
          },
        };
      });
      return;
    }

    // Embed model/usage in editor top border and repo/branch/profile in editor bottom border,
    // eliminating the separate bottom footer line completely.
    let liveTheme: Theme | undefined = ctx.ui.theme;
    ctx.ui.setFooter((tui, theme: Theme, footerData) => {
      const self = { requestRender: () => tui.requestRender() };
      mounted = self;
      liveTheme = theme;
      liveFooterData = footerData;
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
      return {
        render: () => [],
        invalidate() {},
        dispose() {
          unsubscribe();
          if (mounted === self) mounted = undefined;
          if (liveFooterData === footerData) liveFooterData = undefined;
        },
      };
    });

    ctx.ui.setEditorComponent((tui, editorTheme, keybindings) => {
      class BorderFooterEditor extends CustomEditor {
        constructor() {
          super(tui, editorTheme, keybindings, { embedWorkingStatus: true });
        }

        protected override renderTopBorder(width: number, hiddenLineCount: number): string {
          if (hiddenLineCount > 0 || width < 24) return super.renderTopBorder(width, hiddenLineCount);
          const theme = liveTheme ?? ctx.ui.theme;
          if (!theme) return super.renderTopBorder(width, hiddenLineCount);
          const indicator = (this as unknown as {
            workingStatusIndicator?: { renderInBorder?(maxWidth: number): string };
          }).workingStatusIndicator;
          const rawWorking = indicator?.renderInBorder?.(Math.max(1, Math.floor(width * 0.4))) ?? "";
          const working = trimBorderSegment(rawWorking);
          const workingW = visibleWidth(working);
          const modelRoom = Math.max(0, width - (workingW > 0 ? workingW + 10 : 8));
          const model = modelRoom >= 8
            ? formatBorderModel(borderInfo(), modelRoom, footerStyle(theme, snapshot.thinking))
            : "";
          if (!model) return super.renderTopBorder(width, hiddenLineCount);
          return renderRuleWithSegments(width, (s) => this.borderColor(s), working, model);
        }

        protected override renderBottomBorder(width: number, hiddenLineCount: number): string {
          if (width < 16) return super.renderBottomBorder(width, hiddenLineCount);
          const theme = liveTheme ?? ctx.ui.theme;
          if (!theme) return super.renderBottomBorder(width, hiddenLineCount);
          const info = borderInfo();
          const style = footerStyle(theme, snapshot.thinking);
          const overflow = hiddenLineCount > 0 ? this.borderColor(`↓ ${hiddenLineCount} more`) : undefined;
          const hasLeft = Boolean(overflow || (info.statuses && info.statuses.length > 0));
          let left = "";
          let locRoom = Math.max(0, width - 5);
          if (hasLeft) {
            const budget = Math.max(0, width - 9);
            const minLoc = Math.min(20, Math.floor(budget * 0.5));
            const leftMax = Math.max(6, budget - minLoc);
            left = formatBorderStatuses(info.statuses, leftMax, style, overflow);
            locRoom = Math.max(0, budget - visibleWidth(left));
          }
          const loc = locRoom >= 4 ? formatBorderLocation(info, locRoom, style) : "";
          if (!left && !loc) return super.renderBottomBorder(width, hiddenLineCount);
          return renderRuleWithSegments(width, (s) => this.borderColor(s), left, loc);
        }
      }
      return new BorderFooterEditor();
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
