import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getSharedCacheWarmController, type CacheWarmModel } from "../../profiles/core/cache-warm.ts";
import { renderGraphBody } from "./graph-view.ts";
import { ScrollDialog } from "./scroll-dialog.ts";
import { collectCacheSessionMetrics } from "./session-data.ts";
import { applyGraphViewKey, graphViewLabel, type GraphView } from "./view-state.ts";

export default function contextExtension(pi: ExtensionAPI): void {
  pi.registerCommand("context", {
    description: "Show context cache hit graph for the current session",
    handler: async (_args, ctx) => {
      if (ctx.mode !== "tui") {
        ctx.ui.notify("/context requires interactive TUI mode.", "info");
        return;
      }

      const refreshMetrics = () =>
        collectCacheSessionMetrics(ctx.sessionManager, getSharedCacheWarmController()?.snapshot());

      let metrics = refreshMetrics();
      let currentView: GraphView = "per-turn";

      await ctx.ui.custom<void>(
        (_tui, theme, _keybindings, done) =>
          new ScrollDialog(
            theme,
            {
              title: "Context Cache Graph",
              getTitle: () => `Context Cache Graph — ${graphViewLabel(currentView)}`,
              helpText: "1/2/3/4 view • w toggle warm • r refresh • v cycle • ↑/↓ scroll • PgUp/PgDn • q/Esc close",
              renderBody: (innerWidth) => renderGraphBody(theme, metrics, innerWidth, currentView),
              onKey: (data) => {
                const action = applyGraphViewKey(currentView, data);
                if (action.type === "none") {
                  return false;
                }

                if (action.type === "refresh") {
                  metrics = refreshMetrics();
                } else if (action.type === "toggle-warm") {
                  const ctrl = getSharedCacheWarmController();
                  if (ctrl) {
                    ctrl.setEnabled(!ctrl.isEnabled(), ctx.model as CacheWarmModel | undefined);
                    metrics = refreshMetrics();
                  }
                }

                currentView = action.view;
                return true;
              },
            },
            () => done(undefined),
          ),
        {
          overlay: true,
          overlayOptions: {
            anchor: "center",
            width: "90%",
            maxHeight: "90%",
            margin: 1,
          },
        },
      );
    },
  });
}
