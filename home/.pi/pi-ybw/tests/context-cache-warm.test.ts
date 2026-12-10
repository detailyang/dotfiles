import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { getCurrentTools } from "@earendil-works/pi-ai";
import cacheWarmExtension from "../extensions/cache-warm/index.ts";
import contextExtension from "../extensions/context/index.ts";
import { renderGraphBody } from "../extensions/context/graph-view.ts";
import { collectCacheSessionMetrics } from "../extensions/context/session-data.ts";
import { installOrchestratorCacheWarm, setSharedCacheWarmController } from "../profiles/core/cache-warm.ts";
import orchestratorProfile from "../profiles/orchestrator.ts";

const mockTheme: any = {
  fg: (_color: string, text: string) => text,
  bold: (text: string) => text,
};

test("collectCacheSessionMetrics merges persisted cache_warm usage with live history without duplicates", () => {
  const persistedTs = "2026-12-10T10:00:00.000Z";
  const entries: any[] = [
    {
      type: "usage",
      id: "u1",
      parentId: null,
      timestamp: persistedTs,
      kind: "cache_warm",
      provider: "magpie",
      model: "group/opus-jameslee",
      usage: { input: 2, output: 1, cacheRead: 120_000, cacheWrite: 0, cost: { total: 0.0012 } },
      note: "fallback",
    },
    {
      type: "usage",
      id: "u2",
      parentId: "u1",
      timestamp: "2026-12-10T10:04:12.000Z",
      kind: "cache_warm",
      provider: "magpie",
      model: "group/opus-jameslee",
      usage: { input: 2, output: 1, cacheRead: 0, cacheWrite: 120_000, cost: { total: 0.05 } },
      note: "extension override",
    },
  ];

  const sessionManager: any = {
    getEntries: () => entries,
    getBranch: () => [],
  };

  const metrics = collectCacheSessionMetrics(sessionManager, {
    enabled: true,
    ttlSec: 280,
    refreshSec: 252,
    maxActiveSec: 5400,
    nextWarmAt: Date.parse("2026-12-10T10:08:24.000Z"),
    lastWarmAt: Date.parse("2026-12-10T10:04:12.000Z"),
    history: [
      {
        timestamp: "2026-12-10T10:00:00.400Z", // within 2s of persistedTs -> deduped
        source: "fallback",
        status: "hit",
        cacheRead: 120_000,
        cacheWrite: 0,
        cost: 0.0012,
        note: "fallback",
      },
      {
        timestamp: "2026-12-10T10:04:22.000Z",
        source: "retry",
        status: "error",
        cacheRead: 0,
        cacheWrite: 0,
        cost: 0,
        note: "502 Bad Gateway",
      },
    ],
  });

  assert.ok(metrics.cacheWarm);
  assert.equal(metrics.cacheWarm.enabled, true);
  assert.equal(metrics.cacheWarm.hitCount, 1);
  assert.equal(metrics.cacheWarm.missCount, 1);
  assert.equal(metrics.cacheWarm.errorCount, 1);
  assert.equal(metrics.cacheWarm.recentPings.length, 3);
  assert.ok(Math.abs(metrics.cacheWarm.totalCost - 0.0512) < 1e-6);

  const perTurnLines = renderGraphBody(mockTheme, metrics, 80, "per-turn", Date.parse("2026-12-10T10:05:00.000Z"));
  const perTurnText = perTurnLines.join("\n");
  assert.match(perTurnText, /Cache Warm: on \(4m40s TTL, ~4m12s refresh, cap 1h30m\)/);
  assert.match(perTurnText, /1 hit, 1 miss, 1 err/);
  assert.match(perTurnText, /next in 3m24s/);

  const warmLines = renderGraphBody(mockTheme, metrics, 80, "warm", Date.parse("2026-12-10T10:05:00.000Z"));
  const warmText = warmLines.join("\n");
  assert.match(warmText, /Recent warm pings \(3\)/);
  assert.match(warmText, /502 Bad Gateway/);
  assert.match(warmText, /Press w to toggle/);
});

test("fallback replay preserves active tools and performs a fast single retry on error", async () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  let clock = 1_000;
  let attempt = 0;
  const calls: Array<{ context: any }> = [];
  const appendedUsage: any[] = [];
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();

  const pi: any = {
    on(event: string, fn: any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand() {},
    getAllTools: () => [
      { name: "read", description: "Read file", parameters: { type: "object" } },
      { name: "bash", description: "Run shell", parameters: { type: "object" } },
    ],
    getActiveTools: () => ["read"],
    appendUsage: (entry: any) => appendedUsage.push(entry),
  };

  const ctx: any = {
    model: { id: "opus", provider: "magpie", api: "anthropic-messages", promptCache: { short: 280 } },
    getSystemPrompt: () => "System prompt",
    sessionManager: { getSessionId: () => "sess-retry-1" },
    modelRegistry: {
      streamSimple(_model: any, context: any) {
        calls.push({ context });
        attempt += 1;
        if (attempt === 1) {
          return {
            result: () => Promise.resolve({ stopReason: "error", errorMessage: "upstream 502" }),
          };
        }
        return {
          result: () =>
            Promise.resolve({
              stopReason: "stop",
              provider: "magpie",
              model: "opus",
              usage: { input: 2, output: 1, cacheRead: 95_000, cacheWrite: 0, cost: { total: 0.001 } },
            }),
        };
      },
    },
  };

  const ctrl = installOrchestratorCacheWarm(pi, {
    enabled: () => true,
    ttlSec: () => 280,
    now: () => clock,
    fallbackDelayMs: 80,
    fallbackBufferMs: 5,
    fallbackRetryDelayMs: 15,
  });

  for (const fn of handlers.get("context_with_system") ?? []) {
    await fn({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, ctx);
  }
  for (const fn of handlers.get("agent_end") ?? []) {
    await fn({ messages: [] }, ctx);
  }

  await sleep(130);
  assert.equal(calls.length, 2, "must perform fast single retry after fallback error");
  const tools = calls[0]!.context.tools ?? getCurrentTools(calls[0]!.context.messages);
  assert.deepEqual(
    tools.map((t: any) => t.name),
    ["read"],
    "fallback replay context must include active tools",
  );
  assert.equal(appendedUsage.length, 1);
  assert.equal(appendedUsage[0].note, "fallback retry");
  assert.deepEqual(
    ctrl.snapshot().history.map((p) => [p.source, p.status]),
    [
      ["fallback", "error"],
      ["retry", "hit"],
    ],
  );
  ctrl.dispose();
});

test("shared cacheWarmExtension and orchestratorProfile share one controller per runtime without double registration", async (t) => {
  setSharedCacheWarmController(undefined);
  t.after(() => setSharedCacheWarmController(undefined));

  const dir = mkdtempSync(join(tmpdir(), "pi-shared-warm-"));
  mkdirSync(join(dir, "profiles"), { recursive: true });
  writeFileSync(
    join(dir, "profiles", "config.json"),
    JSON.stringify({
      orchestrator: {
        coordinator: {
          cacheWarm: true,
          cacheWarmTtlSec: 280,
          cacheWarmMaxActiveSec: 5400,
        },
      },
    }),
  );

  const events = { id: "shared-bus" };
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();

  const makePi = (): any => ({
    events,
    on(event: string, fn: any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, cmd: any) {
      assert.equal(commands.has(name), false, `command ${name} must not be registered twice`);
      commands.set(name, cmd);
    },
    registerTool() {},
    registerMessageRenderer() {},
    getAllTools: () => [],
    getActiveTools: () => [],
  });

  const ctrl = cacheWarmExtension(makePi(), { agentDir: dir });
  orchestratorProfile(makePi(), { agentDir: dir });

  assert.equal((handlers.get("cache_warming_decision") ?? []).length, 1);
  assert.equal(commands.has("warm"), true);
  assert.match(ctrl.describe(), /4m40s TTL/);
  ctrl.dispose();
});

test("/context w keybinding toggles shared Cache Warm state in-place", async (t) => {
  setSharedCacheWarmController(undefined);
  t.after(() => setSharedCacheWarmController(undefined));

  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const commands = new Map<string, any>();
  const pi: any = {
    events: { id: "ctx-bus" },
    on(event: string, fn: any) {
      const list = handlers.get(event) ?? [];
      list.push(fn);
      handlers.set(event, list);
    },
    registerCommand(name: string, cmd: any) {
      commands.set(name, cmd);
    },
  };

  const ctrl = cacheWarmExtension(pi);
  contextExtension(pi);

  let renderedBefore = "";
  let renderedAfter = "";
  const model: any = { id: "opus", provider: "magpie" };
  const ctx: any = {
    mode: "tui",
    model,
    sessionManager: { getEntries: () => [], getBranch: () => [] },
    ui: {
      notify() {},
      async custom(factory: any) {
        const dialog = factory({}, mockTheme, {}, () => {});
        renderedBefore = dialog.render(90).join("\n");
        dialog.handleInput("w");
        renderedAfter = dialog.render(90).join("\n");
      },
    },
  };

  await commands.get("context").handler("", ctx);
  assert.match(renderedBefore, /Cache Warm: on/);
  assert.match(renderedAfter, /Cache Warm: off/);
  assert.equal(ctrl.isEnabled(), false);
  ctrl.dispose();
});
