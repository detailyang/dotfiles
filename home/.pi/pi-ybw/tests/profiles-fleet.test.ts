import assert from "node:assert/strict";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { ExecutorRegistry } from "../profiles/core/executor-registry.ts";
import { fleetLines, transcriptLines } from "../profiles/ui/format.ts";
import { FleetList } from "../profiles/ui/fleet.ts";
import { ExecutorViewer } from "../profiles/ui/viewer.ts";

const paint = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const DOWN = "\x1b[B";
const UP = "\x1b[A";
const ENTER = "\r";
const ESC = "\x1b";

function fakeAgent() {
  const steered: unknown[] = [];
  return {
    steered,
    agent: { steer: (message: unknown) => steered.push(message), state: { messages: [] as unknown[] } } as any,
  };
}

function harness(editorText = "") {
  const registry = new ExecutorRegistry();
  const fleet = new FleetList(registry);
  let handler: ((data: string) => { consume?: boolean } | undefined) | undefined;
  let widget: any;
  const notices: string[] = [];
  const opened: number[] = [];
  const ui: any = {
    setWidget: (_key: string, content: unknown) => { widget = content; },
    onTerminalInput: (fn: typeof handler) => { handler = fn; return () => { handler = undefined; }; },
    getEditorText: () => editorText,
    notify: (text: string) => notices.push(text),
    custom: async () => undefined,
  };
  fleet.attach(ui);
  fleet.open = async (id: number) => { opened.push(id); };
  const key = (data: string) => handler!(data);
  const render = (width = 100) => (typeof widget === "function" ? widget({ requestRender() {} }, paint).render(width) : []);
  return { registry, fleet, key, render, notices, opened, widget: () => widget };
}

test("the registry steers only a running executor and stops each one alone", () => {
  const registry = new ExecutorRegistry();
  const a = registry.create({ label: "a", task: "ta", model: "m", background: false });
  const b = registry.create({ label: "b", task: "tb", model: "m", background: true });
  const { agent, steered } = fakeAgent();
  a.agent = agent;
  assert.equal(registry.steer(a.id, "use x"), false, "a queued executor cannot be steered");
  registry.update(a, { phase: "running" });
  assert.equal(registry.steer(a.id, "  "), false);
  assert.equal(registry.steer(a.id, "use x"), true);
  assert.deepEqual((steered[0] as { content: string }).content, "use x");
  assert.equal(registry.stop(a.id), true);
  assert.equal(a.controller.signal.aborted, true);
  assert.equal(b.controller.signal.aborted, false);
  registry.update(a, { phase: "stopped" });
  assert.ok(a.endedAt);
  assert.equal(registry.stop(a.id), false);
  assert.deepEqual(registry.active().map((record) => record.id), [b.id]);
});

test("the fleet takes ↓ only at an empty prompt and only while executors exist", () => {
  const empty = harness();
  assert.equal(empty.key(DOWN), undefined);
  empty.registry.create({ label: "a", task: "t", model: "m", background: false });
  assert.deepEqual(empty.key(DOWN), { consume: true });

  const typing = harness("half a sentence");
  typing.registry.create({ label: "a", task: "t", model: "m", background: false });
  assert.equal(typing.key(DOWN), undefined);
  typing.fleet.dispose();
  empty.fleet.dispose();
});

test("fleet keys select, open, stop with confirmation, and return to the prompt", () => {
  const h = harness();
  const a = h.registry.create({ label: "alpha", task: "t", model: "m", background: false });
  const b = h.registry.create({ label: "beta", task: "t", model: "m", background: true });
  h.registry.update(a, { phase: "running" });
  h.registry.update(b, { phase: "running" });
  h.key(DOWN);
  assert.match(h.render().find((line: string) => line.includes("alpha"))!, /^├─❯/);
  h.key(DOWN);
  assert.match(h.render().find((line: string) => line.includes("beta"))!, /^└─❯/);
  h.key(ENTER);
  assert.deepEqual(h.opened, [b.id]);

  h.key(DOWN);
  h.key("x");
  assert.equal(b.controller.signal.aborted, false, "one x only arms the stop");
  h.key("x");
  assert.equal(b.controller.signal.aborted, true);
  assert.equal(a.controller.signal.aborted, false);

  // Up past the first row returns to the prompt.
  h.key(UP);
  assert.match(h.render().find((line: string) => line.includes("alpha"))!, /^├─❯/);
  assert.deepEqual(h.key(UP), { consume: true });
  assert.equal(h.key("a"), undefined, "the prompt gets keys again");
  h.key(DOWN);
  assert.equal(h.key(ESC)?.consume, true);
  assert.equal(h.key(UP), undefined);
  h.fleet.dispose();
});

test("finished executors linger, then the widget clears", () => {
  const h = harness();
  const a = h.registry.create({ label: "a", task: "t", model: "m", background: false });
  assert.equal(h.fleet.rows().length, 1);
  h.registry.update(a, { phase: "done", outcome: "verified" });
  assert.equal(h.fleet.rows().length, 1);
  assert.match(h.render().join("\n"), /○ Executors[\s\S]*└─ ✓ a  #1 verified · /);
  assert.equal(h.fleet.rows(a.endedAt! + 60_000).length, 0);
  h.fleet.dispose();
  assert.equal(h.widget(), undefined);
});

test("the widget draws the pi-subagents tree: running rows with activity, finished rows, queued count", () => {
  const registry = new ExecutorRegistry();
  const reading = registry.create({ label: "Find TODOs", task: "t", model: "m", background: false });
  const thinking = registry.create({ label: "Count LOC", task: "t", model: "m", background: true });
  const done = registry.create({ label: "Summarize", task: "t", model: "m", background: false });
  const waiting = [1, 2, 3].map(() => registry.create({ label: "later", task: "t", model: "m", background: false }));
  registry.update(reading, { phase: "running", startedAt: 0, turns: 2, toolCalls: 3 });
  reading.activeTools.set("c1", "read");
  reading.activeTools.set("c2", "read");
  registry.update(thinking, { phase: "running", startedAt: 0 });
  registry.update(done, { phase: "done", startedAt: 0, outcome: "verified" });
  done.endedAt = 4_000;
  const rows = [reading, thinking, done, ...waiting];
  assert.deepEqual(fleetLines(rows, { selected: 0, focused: false }, 200, paint, 1_700).map((line) => line.trimEnd()), [
    "● Executors" + " ".repeat(181) + "↓ manage",
    "├─ ⠙ Find TODOs  #1 · ↻2 · 3 tool uses · 1.7s",
    "│     ⎿  reading 2 files…",
    "├─ ⠙ Count LOC (bg)  #2 · 1.7s",
    "│     ⎿  thinking…",
    "├─ ✓ Summarize  #3 verified · 4.0s",
    "└─ ◦ 3 queued",
  ].map((line) => line.trimEnd()));
  thinking.responseText = "I will start by reading the README.\nThen more.";
  assert.match(fleetLines(rows, { selected: 0, focused: false }, 200, paint, 1_700).join("\n"), /⎿  I will start by reading the README\./);
});

test("fleet lines never exceed the width", () => {
  const registry = new ExecutorRegistry();
  const record = registry.create({ label: "a very long label ".repeat(5), task: "t", model: "m", background: true });
  registry.update(record, { phase: "running", last: "bash " + "x".repeat(200) });
  for (const width of [20, 40, 80]) {
    for (const line of fleetLines([record], { selected: 0, focused: true }, width, paint)) assert.ok(visibleWidth(line) <= width, line);
  }
});

test("the transcript shows the task, replies, and tool calls with result heads", () => {
  const lines = transcriptLines([
    { role: "user", content: "add a test", timestamp: 0 },
    { role: "assistant", content: [{ type: "text", text: "Looking." }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "a.ts" } }],
      stopReason: "toolUse", timestamp: 0 } as any,
    { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: Array.from({ length: 9 }, (_, i) => `l${i}`).join("\n") }], isError: false, timestamp: 0 } as any,
    { role: "assistant", content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "make test" } }], stopReason: "toolUse", timestamp: 0 } as any,
  ], 60, paint);
  const joined = lines.join("\n");
  assert.match(joined, /^Task\n  add a test/);
  assert.match(joined, /Looking\./);
  assert.match(joined, /✓ read a\.ts\n  │ l0/);
  assert.match(joined, /… 3 more lines/);
  assert.match(joined, /… bash make test/, "a call without a result shows as pending");
});

test("the viewer steers with Enter, stops with x twice, and closes with Esc", () => {
  const registry = new ExecutorRegistry();
  const record = registry.create({ label: "alpha", task: "do it", model: "m", background: false });
  const { agent, steered } = fakeAgent();
  record.agent = agent;
  registry.update(record, { phase: "running" });
  let closed = false;
  const viewer = new ExecutorViewer({ requestRender() {}, terminal: { rows: 30 } }, registry, record, paint, () => { closed = true; });
  assert.match(viewer.render(80).join("\n"), /enter steer · x stop/);

  viewer.handleInput(ENTER);
  for (const ch of "use y") viewer.handleInput(ch);
  assert.match(viewer.render(80).join("\n"), /steer › use y/);
  viewer.handleInput(ENTER);
  assert.equal((steered[0] as { content: string }).content, "use y");
  assert.match(viewer.render(80).join("\n"), /sent; the executor reads it/);

  viewer.handleInput("x");
  assert.equal(record.controller.signal.aborted, false);
  assert.match(viewer.render(80).join("\n"), /x again to stop/);
  viewer.handleInput("x");
  assert.equal(record.controller.signal.aborted, true);

  for (const line of viewer.render(50)) assert.ok(visibleWidth(line) <= 50, line);
  viewer.handleInput(ESC);
  assert.equal(closed, true);
});
