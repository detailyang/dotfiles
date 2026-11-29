/**
 * Responsive footer: location on the left, model and context on the right.
 *
 *   ~/art/github/dotfiles  main ↑2      Advisor · waiting  group/opus xhigh · 42%/356k · $0.123
 *   dotfiles  main ↑2                                                   opus xhigh · 42%
 *
 * `/footer` switches between this footer and Pi's default until the next reload.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ExtensionAPI, ExtensionContext, Theme, ThemeColor } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { sep } from "node:path";
import { readDivergence } from "./git.ts";
import { layoutFooter, type FooterInfo, type FooterRole } from "./layout.ts";

type Snapshot = Pick<FooterInfo, "cwd" | "model" | "context" | "cost"> & { thinking?: ThinkingLevel };

const COLORS: Record<Exclude<FooterRole, "thinking">, ThemeColor> = {
  path: "dim",
  branch: "muted",
  sync: "accent",
  model: "text",
  context: "dim",
  warning: "warning",
  error: "error",
  cost: "dim",
  status: "muted",
  separator: "dim",
};

function displayPath(cwd: string): string {
  const home = homedir();
  if (cwd === home) return "~";
  return cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
}

/** Session total like Pi's footer; subscription logins have no meaningful price. */
function sessionCost(ctx: ExtensionContext): number | undefined {
  let total = 0;
  for (const entry of ctx.sessionManager.getEntries()) {
    const usage = entry.type === "message"
      ? (entry.message.role === "assistant" || entry.message.role === "toolResult" ? entry.message.usage : undefined)
      : (entry.type === "compaction" || entry.type === "branch_summary" ? entry.usage : undefined);
    total += usage?.cost.total ?? 0;
  }
  if (!(total > 0) || (ctx.model && ctx.modelRegistry.isUsingOAuth(ctx.model))) return undefined;
  return total;
}

function sanitize(text: string): string {
  return text.replace(/[\r\n\t]/g, " ").replace(/ +/g, " ").trim();
}

export default function footer(pi: ExtensionAPI) {
  let enabled = true;
  let cwd = process.cwd();
  let snapshot: Snapshot = { cwd: displayPath(cwd) };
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
      cwd: displayPath(cwd),
      model: ctx.model?.id,
      thinking: thinking === "off" ? undefined : thinking,
      context: usage ? { tokens: usage.tokens, window: usage.contextWindow } : undefined,
      cost: sessionCost(ctx),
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
      const style = (role: FooterRole, text: string) => role === "thinking"
        ? theme.getThinkingBorderColor(snapshot.thinking ?? "off")(text)
        : theme.fg(COLORS[role], text);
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
