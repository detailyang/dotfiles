/**
 * Footer for the advisor pane. The state dot shares the first line with the
 * project and model, so the pane never grows a one-character status line.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { footerStyle, layoutFooter, type FooterInfo } from "../footer/layout.ts";

export type AdvisorState = "ready" | "working" | "error";

const DOT_COLORS: Record<AdvisorState, ThemeColor> = {
  ready: "success",
  working: "warning",
  error: "error",
};

export interface AdvisorFooter {
  set(state: AdvisorState): void;
}

interface Snapshot {
  dir: string;
  model?: string;
  thinking?: ThinkingLevel;
  context?: FooterInfo["context"];
}

export function installAdvisorFooter(pi: ExtensionAPI): AdvisorFooter {
  let state: AdvisorState = "ready";
  let snapshot: Snapshot = { dir: "" };
  let mounted: { requestRender(): void } | undefined;

  const refresh = () => mounted?.requestRender();

  const update = (ctx: ExtensionContext) => {
    const usage = ctx.getContextUsage();
    const thinking = ctx.model?.reasoning ? pi.getThinkingLevel() : undefined;
    snapshot = {
      dir: basename(ctx.cwd) || ctx.cwd,
      model: ctx.model?.name?.trim() || ctx.model?.id,
      thinking: thinking === "off" ? undefined : thinking,
      context: usage ? { tokens: usage.tokens, window: usage.contextWindow } : undefined,
    };
    refresh();
  };

  pi.on("session_start", (_event, ctx) => {
    update(ctx);
    if (ctx.mode !== "tui") return;
    ctx.ui.setFooter((tui, theme: Theme, footerData) => {
      const self = { requestRender: () => tui.requestRender() };
      mounted = self;
      const unsubscribe = footerData.onBranchChange(() => tui.requestRender());
      return {
        render(width: number): string[] {
          return layoutFooter(
            { ...snapshot, icon: theme.fg(DOT_COLORS[state], "●"), branch: footerData.getGitBranch() },
            width,
            footerStyle(theme, snapshot.thinking),
          );
        },
        invalidate() {},
        dispose() {
          unsubscribe();
          if (mounted === self) mounted = undefined;
        },
      };
    });
  });

  // Pi has no generic state event; these cover model, thinking, and context usage.
  pi.on("input", (_event, ctx) => update(ctx));
  pi.on("turn_end", (_event, ctx) => update(ctx));
  pi.on("model_select", (_event, ctx) => update(ctx));
  pi.on("thinking_level_select", (_event, ctx) => update(ctx));
  pi.on("session_compact", (_event, ctx) => update(ctx));

  return {
    set(next) {
      if (next === state) return;
      state = next;
      refresh();
    },
  };
}
