import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ExecutorRegistry, type NewExecutor } from "../profiles/core/executor-registry.ts";
import { HOLD_MS, Outbox } from "../profiles/core/outbox.ts";
import { cardDetails, cardLines } from "../profiles/orchestrator.ts";
import { FleetView, fleetLines } from "../profiles/ui/fleet.ts";
import { ExecutorViewer } from "../profiles/ui/viewer.ts";
import { ExecutorWidget, widgetLines } from "../profiles/ui/widget.ts";

const paint = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

const spec = (label: string, background = false): NewExecutor => ({ label, task: `task ${label}`, model: "m", thinking: "off", background, maxTurns: 30 });

function fakeSession(messages: unknown[] = []) {
  const steered: string[] = [];
  return { steered, session: { messages, subscribe: () => () => {}, prompt: async () => {}, steer: async (text: string) => { steered.push(text); }, abort: async () => {}, dispose() {} } as any };
}

function harness(editorText = "") {
  const registry = new ExecutorRegistry();
  const opened: number[] = [];
  const fleet = new FleetView(registry, async (id) => { opened.push(id); });
  let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let widget: any;
  const statuses = new Map<string, string | undefined>();
  const ui: any = {
    setWidget: (_key: string, content: unknown) => { widget = content; },
    setStatus: (key: string, value: string | undefined) => { statuses.set(key, value); },
    onTerminalInput: (fn: typeof handler) => { handler = fn; return () => { handler = undefined; }; },
    getEditorText: () => editorText,
  };
  fleet.attach(ui);
  const add = (label: string, background = false) => {
    const record = registry.create(spec(label, background));
    record.session = fakeSession().session;
    registry.update(record, { phase: "running", startedAt: Date.now() });
    return record;
  };
  const key = (data: string) => handler?.(data);
  const render = (width = 100) => (typeof widget === "function" ? widget({ requestRender() {} }, paint).render(width) : []);
  return { registry, fleet, add, key, render, opened, statuses, widget: () => widget };
}

test("the registry steers only a running executor and stops each one alone", () => {
  const registry = new ExecutorRegistry();
  const a = registry.create(spec("a"));
  const b = registry.create(spec("b", true));
  const { session, steered } = fakeSession();
  a.session = session;
  assert.equal(registry.steer(a.id, "use x"), false, "a queued executor cannot be steered");
  registry.update(a, { phase: "running" });
  assert.equal(registry.steer(a.id, "  "), false);
  assert.equal(registry.steer(a.id, "use x"), true);
  assert.deepEqual(steered, ["use x"]);
  assert.equal(registry.stop(a.id), true);
  assert.equal(a.controller.signal.aborted, true);
  assert.equal(b.controller.signal.aborted, false);
  registry.update(a, { phase: "stopped" });
  assert.ok(a.endedAt);
  assert.equal(registry.stop(a.id), false);
  assert.deepEqual(registry.active().map((record) => record.id), [b.id]);
});

test("the registry follows live tools, streamed text, and token use", () => {
  const registry = new ExecutorRegistry();
  const a = registry.create(spec("a"));
  registry.track(a, { type: "tool_execution_start", toolCallId: "1", toolName: "read", args: {} } as any);
  assert.deepEqual([...a.activeTools.values()], ["read"]);
  registry.track(a, { type: "tool_execution_end", toolCallId: "1", toolName: "read", result: "", isError: false } as any);
  assert.equal(a.activeTools.size, 0);
  registry.track(a, { type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "Hello" } } as any);
  assert.equal(a.responseText, "Hello");
  registry.track(a, { type: "message_end", message: { role: "assistant", usage: { totalTokens: 1200 } } } as any);
  assert.equal(a.tokens, 1200);
});

test("the widget draws the pi-subagents tree for background executors", () => {
  const registry = new ExecutorRegistry();
  const reading = registry.create(spec("Find TODOs", true));
  const thinking = registry.create(spec("Count LOC", true));
  const done = registry.create(spec("Summarize", true));
  const waiting = [1, 2, 3].map(() => registry.create(spec("later", true)));
  registry.update(reading, { phase: "running", startedAt: 0, turns: 2, toolCalls: 3 });
  reading.activeTools.set("c1", "read");
  reading.activeTools.set("c2", "read");
  registry.update(thinking, { phase: "running", startedAt: 0 });
  registry.update(done, { phase: "done", startedAt: 0, outcome: "verified" });
  done.endedAt = 4_000;
  const lines = widgetLines([reading, thinking, done, ...waiting], paint, 200, 1_700);
  assert.equal(lines[0], "● Orchestrator");
  assert.match(lines.join("\n"), /├─ ✓ Summarize · 4\.0s\n/);
  assert.match(lines.join("\n"), /├─ \S Find TODOs · 3 tool uses · 1\.7s\n│    ⎿  reading 2 files…/);
  assert.match(lines.join("\n"), /Count LOC · 1\.7s\n│    ⎿  thinking…/);
  assert.equal(lines.at(-1), "└─ ◦ 3 queued");
  assert.doesNotMatch(lines.join("\n"), /#\d|↻/, "rows name executors by label, without ids or turn counts");
  for (const width of [20, 40]) for (const line of widgetLines([reading, thinking], paint, width)) assert.ok(visibleWidth(line) <= width, line);
});

test("the widget is the one live view: it lists blocking and background executors", () => {
  const registry = new ExecutorRegistry();
  const widget = new ExecutorWidget(registry);
  const blocking = registry.create(spec("blocking"));
  const bg = registry.create(spec("bg", true));
  assert.deepEqual(widget.visible().map((record) => record.id), [blocking.id, bg.id], "a queued executor is listed");
  assert.match(widgetLines(widget.visible(), paint, 200).at(-1)!, /◦ 2 queued/);
  registry.update(blocking, { phase: "running", startedAt: Date.now() });
  registry.update(bg, { phase: "running", startedAt: Date.now() });
  const rows = widgetLines(widget.visible(), paint, 200);
  assert.equal(rows.length, 5, "header plus a stats line and an activity line per executor");
  assert.match(rows.join("\n"), /├─ \S blocking · [\s\S]*└─ \S bg · /);
  widget.mode = "background";
  assert.deepEqual(widget.visible().map((record) => record.id), [bg.id]);
  widget.mode = "all";
  registry.update(bg, { phase: "done" });
  assert.equal(widget.visible().length, 2, "a finished row stays until the next turn");
  widget.onTurn();
  assert.equal(widget.visible().length, 1);
  widget.dispose();
});

test("FleetView lists a queued executor before it has a session", () => {
  const registry = new ExecutorRegistry();
  const fleet = new FleetView(registry, async () => {});
  const queued = registry.create(spec("queued"));
  assert.deepEqual(fleet.rows().map((record) => record.id), [queued.id]);
  fleet.dispose();
});

test("FleetView takes ↓ only at an empty prompt and only while executors exist", () => {
  const empty = harness();
  assert.equal(empty.key(DOWN), undefined);
  empty.add("a");
  assert.deepEqual(empty.key(DOWN), { consume: true });

  const typing = harness("half a sentence");
  typing.add("a");
  assert.equal(typing.key(DOWN), undefined);
  typing.fleet.dispose();
  empty.fleet.dispose();
});

test("FleetView keys select rows, open one, stop with x, and return to the prompt", async () => {
  const h = harness();
  h.statuses.set("pi-profile", "orchestrator");
  const a = h.add("alpha");
  const b = h.add("beta", true);
  const rendered = h.render(100).join("\n");
  assert.equal(h.statuses.get("pi-profile"), "orchestrator");
  assert.equal(h.statuses.get("pi-profile-badge"), undefined);
  assert.doesNotMatch(rendered, /── Orchestrator|running|manage|enter view|x stop|\bmain\b|⎿|\(bg\)/);
  assert.match(rendered, /alpha/);
  assert.match(rendered, /beta/);
  h.key(DOWN);
  assert.match(h.render(100).find((line: string) => line.includes("alpha"))!, /┃ .*alpha/);
  h.key(DOWN);
  assert.match(h.render(100).find((line: string) => line.includes("beta"))!, /┃ .*beta/);
  h.key(ENTER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.opened, [b.id]);
  assert.equal(a.controller.signal.aborted, false);

  // `x` stops the currently selected active executor directly from the dock.
  h.key("x");
  assert.equal(b.controller.signal.aborted, true);

  h.key(UP);
  assert.match(h.render(100).find((line: string) => line.includes("alpha"))!, /┃ .*alpha/);
  assert.deepEqual(h.key(UP), { consume: true });
  assert.equal(h.key("a"), undefined, "the prompt gets keys again");
  h.key(DOWN);
  assert.equal(h.key(ESC)?.consume, true);
  assert.equal(h.key(UP), undefined);
  h.fleet.dispose();
  assert.equal(h.statuses.get("pi-profile"), "orchestrator", "disposing FleetView never clears pi-profile");
  assert.equal(h.statuses.get("pi-profile-badge"), undefined);
});

test("selection follows the executor when earlier rows expire and never transfers a stop to its neighbor", async () => {
  const h = harness();
  const first = h.add("first");
  const selected = h.add("selected");
  const last = h.add("last");
  h.key(DOWN);
  h.key(DOWN);
  h.registry.update(first, { phase: "done", endedAt: Date.now() - 60_000 });
  assert.match(h.render().join("\n"), /┃ ● selected/);
  h.key(ENTER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(h.opened, [selected.id]);
  h.registry.update(selected, { phase: "done", endedAt: Date.now() - 60_000 });
  h.key("x");
  assert.equal(last.controller.signal.aborted, false);
  assert.doesNotMatch(h.render().join("\n"), /┃/);
  h.fleet.dispose();
});

test("a long task tree bounds its height and keeps the focused executor and its task visible", () => {
  const registry = new ExecutorRegistry();
  const tasks = Array.from({ length: 24 }, (_, i) => ({ id: `T${i}`, title: `任务 ${i}`, status: "in_progress" as const }));
  const rows = tasks.map(({ id }) => registry.create({ ...spec(`worker-${id}`), taskId: id }));
  for (const row of rows) registry.update(row, { phase: "running" });
  for (const selected of [0, 12, 23]) {
    const selectedId = rows[selected]!.id;
    const lines = fleetLines(rows, { selectedId }, paint, 40, 0, undefined, { tasks });
    assert.ok(lines.length <= 12, `got ${lines.length} rows`);
    assert.ok(lines.every((line) => visibleWidth(line) <= 40));
    assert.ok(lines.some((line) => line.includes(`T${selected}  任务 ${selected}`)));
    assert.ok(lines.some((line) => line.includes(`┃ › ● worker-T${selected}`)));
    assert.match(lines.join("\n"), /more/);
  }
});

test("narrow task rows keep the title beside dependencies and do not advertise queued work as ready", () => {
  const registry = new ExecutorRegistry();
  const queued = registry.create({ ...spec("审查测试"), taskId: "T4" });
  const tasks = [
    { id: "T3", title: "补充测试", status: "blocked" as const, waitingOn: ["T1", "T2", "build-configuration"] },
    { id: "T4", title: "检查文档", status: "pending" as const },
  ];
  for (const width of [20, 32, 45, 80]) {
    const lines = fleetLines([queued], {}, paint, width, 0, undefined, { tasks });
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    assert.match(lines[0]!, /○ T3/);
    if (width >= 32) assert.match(lines[0]!, /补充测试.*T1/);
    assert.doesNotMatch(lines[1]!, /ready/);
  }
});

test("very narrow docks keep selection and task ids ahead of token counts and status text", () => {
  const registry = new ExecutorRegistry();
  const row = registry.create({ ...spec("检查\n文档"), taskId: "T32" });
  registry.update(row, { phase: "running", tokens: 103_600 });
  const tasks = [{ id: "T32", title: "检查\n文档", status: "in_progress" as const },
    { id: "T33", title: "Build", status: "failed" as const }];
  for (const width of [12, 20, 48]) {
    const lines = fleetLines([row], { selectedId: row.id }, paint, width, 0, undefined, { tasks });
    assert.match(lines[1]!, /┃ › ●/);
    assert.match(lines[2]!, /T33/);
    assert.ok(lines.every((line) => !line.includes("\n") && visibleWidth(line) <= width));
  }
});

test("independently rendered executors get distinct colors when they share the dock", () => {
  const registry = new ExecutorRegistry();
  const rows = Array.from({ length: 11 }, (_, index) => registry.create(spec(String(index))));
  const ansi = { ...paint, fg: (_color: string, text: string) => `\x1b[34m${text}\x1b[39m` };
  for (const row of rows) {
    registry.update(row, { phase: "running" });
    fleetLines([row], {}, ansi, 80);
  }
  for (const a of rows) for (const b of rows) {
    if (a.id >= b.id) continue;
    const colors = fleetLines([a, b], {}, ansi, 80).map((line) => /38;2;([\d;]+)m●/.exec(line)?.[1]);
    assert.notEqual(colors[0], colors[1]);
  }
});

test("a static board stops redrawing after the last executor disappears", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"] });
  const registry = new ExecutorRegistry();
  const fleet = new FleetView(registry, async () => {}, undefined, () => ({
    tasks: [{ id: "T1", title: "Docs", status: "pending" }],
  }));
  let renders = 0;
  fleet.attach({
    setWidget: (_key, content) => {
      if (typeof content === "function") content({ requestRender: () => renders++ } as never, paint as never);
    },
    onTerminalInput: () => () => {}, getEditorText: () => "",
  });
  const worker = registry.create(spec("active"));
  registry.update(worker, { phase: "running" });
  const live = renders;
  t.mock.timers.tick(500);
  assert.ok(renders > live);
  registry.update(worker, { phase: "done" });
  t.mock.timers.tick(5_000);
  const idle = renders;
  t.mock.timers.tick(5_000);
  assert.equal(renders, idle);
  fleet.dispose();
});

test("finished executors linger in FleetView, then it clears", () => {
  const h = harness();
  const a = h.add("a");
  h.registry.update(a, { phase: "done", outcome: "verified" });
  assert.equal(h.fleet.rows().length, 1);
  assert.equal(h.fleet.rows(a.endedAt! + 60_000).length, 0);
  h.fleet.dispose();
  assert.equal(h.widget(), undefined);
});

test("fleet lines scroll past five rows and never exceed the width", () => {
  const registry = new ExecutorRegistry();
  const rows = Array.from({ length: 8 }, (_, index) => {
    const record = registry.create(spec(`label ${index} `.repeat(6), true));
    registry.update(record, { phase: "running", startedAt: 0 });
    return record;
  });
  const lines = fleetLines(rows, { selectedId: rows[7]!.id }, paint, 80, 1_000);
  assert.match(lines.join("\n"), /↑ 3 more/);
  assert.equal(fleetLines(rows.slice(0, 2), { selectedId: rows[7]!.id }, paint, 300).filter((line) => line.includes("label")).length, 2,
    "a selection past rows that aged out still renders");
  for (const width of [20, 40, 80]) for (const line of fleetLines(rows, { selectedId: rows[1]!.id }, paint, width)) assert.ok(visibleWidth(line) <= width, line);
});

test("the viewer shows the transcript, steers with Enter, stops with x twice, and closes with Esc", () => {
  const registry = new ExecutorRegistry();
  const record = registry.create(spec("alpha"));
  const { session, steered } = fakeSession([
    { role: "user", content: "add a test", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }], stopReason: "toolUse", timestamp: 0 },
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "l0\nl1" }], isError: false, timestamp: 0 },
  ]);
  record.session = session;
  registry.update(record, { phase: "running" });
  let closed = false;
  const viewer = new ExecutorViewer({ requestRender() {}, terminal: { rows: 40 } } as any, registry, record, paint, undefined, "/", () => { closed = true; });
  const shown = viewer.render(80).join("\n");
  assert.match(shown, /\[User\][\s\S]*add a test[\s\S]*\[Assistant\][\s\S]*Looking\.[\s\S]*✓ read[\s\S]*l0/);
  assert.match(shown, /enter steer · x stop/);

  viewer.handleInput(ENTER);
  for (const ch of "use y") viewer.handleInput(ch);
  assert.match(viewer.render(80).join("\n"), /steer › use y/);
  viewer.handleInput(ENTER);
  assert.deepEqual(steered, ["use y"]);
  assert.match(viewer.render(80).join("\n"), /sent — the executor reads it/);

  viewer.handleInput("x");
  assert.equal(record.controller.signal.aborted, false);
  assert.match(viewer.render(80).join("\n"), /x again to stop/);
  viewer.handleInput("x");
  assert.equal(record.controller.signal.aborted, true);

  for (const line of viewer.render(50)) assert.ok(visibleWidth(line) <= 50, line);
  viewer.handleInput(ESC);
  assert.equal(closed, true);
});

test("the tool card is empty while executors run and one line once a blocking one finishes", () => {
  const registry = new ExecutorRegistry();
  const record = registry.create(spec("alpha"));
  assert.deepEqual(cardLines(cardDetails(record), false, paint), [], "queued");
  registry.update(record, { phase: "running", startedAt: Date.now(), turns: 2, toolCalls: 4 });
  assert.deepEqual(cardLines(cardDetails(record), false, paint), [], "running: the widget shows it");
  registry.update(record, { phase: "done", outcome: "verified" });
  const done = cardLines(cardDetails(record, { checks: [{ id: "test", passed: true }], report: "line 1\nline 2" }), false, paint);
  assert.match(done[0]!, /^✓ Executor  alpha · 4 tool uses · /);
  assert.equal(done[1], "  ⎿  Verified · checks test ✓");
  assert.match(cardLines(cardDetails(record, { report: "line 1\nline 2" }), true, paint).join("\n"), /line 1\n  line 2/);

  const bg = registry.create(spec("beta", true));
  assert.deepEqual(cardLines(cardDetails(bg), false, paint), [], "a background result arrives as its own message");
  registry.update(bg, { phase: "done" });
  assert.deepEqual(cardLines(cardDetails(bg), false, paint), []);
});

test("the outbox holds results until the coordinator's turn ends, then sends one message", async () => {
  const sent: Array<{ content: string; details: number[] }> = [];
  let busy = true;
  const outbox = new Outbox<number>((message) => sent.push(message), () => busy);
  outbox.add("A done", 1);
  outbox.add("B done", 2);
  await new Promise((resolve) => setTimeout(resolve, HOLD_MS + 50));
  assert.equal(sent.length, 0, "nothing interrupts a busy coordinator");
  outbox.onTurnEnd("aborted");
  assert.equal(sent.length, 0, "an aborted turn keeps them");
  outbox.onTurnEnd("toolUse");
  assert.equal(sent.length, 1);
  assert.match(sent[0]!.content, /^2 background executors finished\.\n\nA done\n\nB done$/);
  assert.deepEqual(sent[0]!.details, [1, 2]);

  busy = false;
  outbox.add("C done", 3);
  await new Promise((resolve) => setTimeout(resolve, HOLD_MS + 50));
  assert.equal(sent.length, 2);
  assert.equal(sent[1]!.content, "C done");
  outbox.dispose();
});

test("the advisor card is empty while it thinks, then one line plus the answer", async () => {
  const { adviceLines } = await import("../profiles/advisor.ts");
  assert.deepEqual(adviceLines({ phase: "running", label: "q" }, false, paint), []);
  const done = { phase: "done" as const, label: "Pratt or descent?", stats: "15 token", durationMs: 4_000, answer: "Use Pratt.\nIt handles precedence." };
  assert.deepEqual(adviceLines(done, false, paint), ["✓ Advisor  Pratt or descent? · 15 token · 4.0s", "  ⎿  Use Pratt."]);
  assert.match(adviceLines(done, true, paint).join("\n"), /Use Pratt\.\n  It handles precedence\./);
  assert.equal(adviceLines({ phase: "failed", label: "q", error: "timed out" }, false, paint)[1], "  ⎿  timed out");
});

test("advisor rows use their own names, publish call budget status without consulting count, and offer no steering", async () => {
  const { ADVISOR_NAMES } = await import("../profiles/ui/format.ts");
  const registry = new ExecutorRegistry();
  const record = registry.create(spec("Pratt or descent?"));
  record.session = fakeSession([{ role: "user", content: "q", timestamp: 0 }]).session;
  registry.update(record, { phase: "running", startedAt: Date.now() });
  assert.equal(widgetLines([record], paint, 100, Date.now(), ADVISOR_NAMES)[0], "● Advisor");
  const dock = fleetLines([record], {}, paint, 100, Date.now(), ADVISOR_NAMES, { badge: "1/3 calls" });
  assert.equal(dock.length, 1);
  assert.match(dock[0]!, /Pratt or descent\?/);
  assert.doesNotMatch(dock.join("\n"), /── Advisor|consulting|manage|enter view|x stop|⎿/);
  const statuses = new Map<string, string | undefined>([["pi-profile", "advisor"]]);
  const fleet = new FleetView(registry, async () => {}, ADVISOR_NAMES, () => ({ badge: "1/3 calls" }));
  fleet.attach({
    setWidget: () => {},
    setStatus: (key, value) => { statuses.set(key, value); },
    onTerminalInput: () => () => {},
    getEditorText: () => "",
  });
  assert.equal(statuses.get("pi-profile"), "advisor");
  assert.equal(statuses.get("pi-profile-badge"), "1/3 calls");
  fleet.dispose();
  assert.equal(statuses.get("pi-profile"), "advisor");
  assert.equal(statuses.get("pi-profile-badge"), undefined);
  const viewer = new ExecutorViewer({ requestRender() {}, terminal: { rows: 30 } } as any, registry, record, paint, undefined, "/", () => {}, ADVISOR_NAMES);
  assert.doesNotMatch(viewer.render(80).join("\n"), /enter steer/);
  viewer.handleInput(ENTER);
  assert.doesNotMatch(viewer.render(80).join("\n"), /steer ›/);
});

test("FleetView publishes orchestrator task badge via pi-profile-badge and clears it when idle without touching pi-profile", () => {
  const registry = new ExecutorRegistry();
  const statuses = new Map<string, string | undefined>([["pi-profile", "orchestrator"]]);
  const fleet = new FleetView(registry, async () => {}, undefined, () => ({ badge: "Tasks 2/4" }));
  fleet.attach({
    setWidget: () => {},
    setStatus: (key, value) => { statuses.set(key, value); },
    onTerminalInput: () => () => {},
    getEditorText: () => "",
  });
  assert.equal(statuses.get("pi-profile"), "orchestrator");
  assert.equal(statuses.get("pi-profile-badge"), undefined);
  const record = registry.create(spec("alpha"));
  registry.update(record, { phase: "running", startedAt: Date.now() });
  assert.equal(statuses.get("pi-profile"), "orchestrator");
  assert.equal(statuses.get("pi-profile-badge"), "Tasks 2/4");
  fleet.dispose();
  assert.equal(statuses.get("pi-profile"), "orchestrator");
  assert.equal(statuses.get("pi-profile-badge"), undefined);
});

test("FleetView renders Scheme D unified task tree with nested executors, orphan fallback, keyboard navigation, and 64-col width safety", async () => {
  const registry = new ExecutorRegistry();
  const opened: number[] = [];
  const tasks = [
    { id: "S1", title: "Audit config paths", status: "completed" as const },
    { id: "S2", title: "Refactor footer layout", status: "in_progress" as const },
    { id: "S3", title: "Waiting review", status: "in_progress" as const },
    { id: "S4", title: "Sync runtime files", status: "blocked" as const, waitingOn: ["S2"] },
    { id: "S5", title: "Update docs", status: "pending" as const },
    { id: "S6", title: "Broken check", status: "failed" as const },
  ];
  const fleet = new FleetView(registry, async (id) => { opened.push(id); }, undefined, () => ({
    badge: "Tasks 1/6",
    tasks,
  }));
  let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let widget: any;
  const statuses = new Map<string, string | undefined>();
  fleet.attach({
    setWidget: (_k, content) => { widget = content; },
    setStatus: (k, v) => { statuses.set(k, v); },
    onTerminalInput: (fn) => { handler = fn; return () => { handler = undefined; }; },
    getEditorText: () => "",
  });

  // Orphan executor created first, task-bound executor created second (visual order puts S2's child before orphan).
  const orphan = registry.create({ ...spec("Ad-hoc probe", true), mode: "readonly" });
  orphan.session = fakeSession().session;
  registry.update(orphan, { phase: "running", startedAt: Date.now() });

  const child = registry.create({ ...spec("Edit layout.ts", true), taskId: "S2" });
  child.session = fakeSession().session;
  const startedAt = Date.now() - 140_000;
  registry.update(child, { phase: "running", startedAt, toolCalls: 3, tokens: 4_200 });

  assert.equal(statuses.get("pi-profile-badge"), "Tasks 1/6");
  const render = (width: number) => widget({ requestRender() {} }, paint).render(width) as string[];
  const desktop = render(100);
  const text = desktop.join("\n");
  assert.match(text, /✓ S1  Audit config paths\s+done/);
  assert.match(text, /● S2  Refactor footer layout/);
  assert.match(text, /    › ● Edit layout\.ts/);
  assert.match(text, /\b4\.2k\b/);
  assert.doesNotMatch(text, /\b3t\b|4\.2k ·|2m20s|\b\d+s\b/);
  assert.match(text, /● S3  Waiting review\s+in progress/);
  assert.match(text, /○ S4  Sync runtime files\s+waiting on S2/);
  assert.match(text, /○ S5  Update docs\s+ready/);
  assert.match(text, /✗ S6  Broken check\s+failed/);
  assert.match(text, /● Ad-hoc probe RO/);
  assert.doesNotMatch(text, /\(bg\)|\(ro\)/);

  // Keyboard selection skips task headers and lands on nested executor first, then orphan.
  assert.deepEqual(handler?.(DOWN), { consume: true });
  assert.match(render(100).find((l) => l.includes("Edit layout.ts"))!, /^  ┃ › ● Edit layout\.ts/);
  handler?.(ENTER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, [child.id]);

  assert.deepEqual(handler?.(DOWN), { consume: true });
  assert.match(render(100).find((l) => l.includes("Ad-hoc probe"))!, /^┃ ● Ad-hoc probe RO/);
  handler?.(ENTER);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(opened, [child.id, orphan.id]);

  // Distinct 24-bit RGB jewel colors for 5 concurrent active executors, stable across renders.
  const ansiPaint = { fg: (_color: string, t: string) => `\x1b[34m${t}\x1b[39m`, bold: (t: string) => t };
  const five = Array.from({ length: 5 }, (_, i) => {
    const rec = registry.create(spec(`worker-${i + 1}`));
    registry.update(rec, { phase: "running", startedAt: Date.now() });
    return rec;
  });
  const extractRgb = (lines: string[]) => lines.map((line) => {
    const match = /\x1b\[38;2;(\d+;\d+;\d+)m●\x1b\[39m/.exec(line);
    assert.ok(match, `expected 24-bit RGB ● in: ${JSON.stringify(line)}`);
    return match[1]!;
  });
  const firstPass = extractRgb(fleetLines(five, {}, ansiPaint, 100, 0));
  assert.equal(new Set(firstPass).size, 5, `expected 5 distinct RGB colors, got: ${firstPass.join(", ")}`);
  const secondPass = extractRgb(fleetLines(five, {}, ansiPaint, 100, 200));
  assert.deepEqual(secondPass, firstPass, "same executors keep stable colors across renders");

  // Semantic activity colors & animated thinking dots.
  const fgCalls: Array<[string, string]> = [];
  const recPaint = { fg: (color: string, t: string) => { fgCalls.push([color, t]); return t; }, bold: (t: string) => t };
  const t0 = fleetLines([child], {}, recPaint, 100, startedAt + 140_000).join("\n");
  assert.match(t0, /thinking\.{1,3}/);
  assert.ok(fgCalls.some(([c, t]) => c === "muted" && /^thinking\.{1,3}$/.test(t)));

  fgCalls.length = 0;
  child.activeTools.set("c1", "codemode");
  const cm = fleetLines([child], {}, recPaint, 100, startedAt + 140_000).join("\n");
  assert.match(cm, /codemode/);
  assert.ok(fgCalls.some(([c, t]) => c === "accent" && t.includes("codemode")));

  fgCalls.length = 0;
  child.activeTools.set("c1", "read");
  fleetLines([child], {}, recPaint, 100, startedAt + 140_000);
  assert.ok(fgCalls.some(([c, t]) => c === "mdLink" && t.includes("reading")));
  child.activeTools.clear();

  // Width safety at 100 cols and 64 cols (mobile), plus folding when > 8 tasks.
  for (const width of [64, 100]) {
    for (const line of render(width)) assert.ok(visibleWidth(line) <= width, `width ${width}: ${line}`);
  }
  const manyTasks = [
    ...Array.from({ length: 7 }, (_, i) => ({ id: `T${i + 1}`, title: `Done task ${i + 1}`, status: "completed" as const })),
    { id: "T8", title: "Active task", status: "in_progress" as const },
    { id: "T9", title: "Blocked task", status: "blocked" as const, waitingOn: ["T8"] },
    { id: "T10", title: "Ready task", status: "pending" as const },
  ];
  const activeRec = registry.create({ ...spec("Run T8"), taskId: "T8" });
  registry.update(activeRec, { phase: "running", startedAt: Date.now() });
  const folded = fleetLines([activeRec], {}, paint, 64, Date.now(), undefined, { tasks: manyTasks });
  assert.match(folded[0]!, /✓ 2 completed/);
  assert.ok(folded.some((l) => l.includes("Run T8")), "running executor stays visible");
  for (const line of folded) assert.ok(visibleWidth(line) <= 64, line);

  fleet.dispose();
});
