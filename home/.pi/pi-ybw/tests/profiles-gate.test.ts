import assert from "node:assert/strict";
import test from "node:test";
import { scopesOverlap, WorkspaceGate } from "../profiles/core/workspace-gate.ts";

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("scope comparisons recognize Pi path references and directory boundaries", () => {
  assert.ok(scopesOverlap(["@./src/feature/"], ["src\\feature\\index.ts"]));
  assert.ok(!scopesOverlap(["src/feature"], ["src/features/index.ts"]));
});

test("the gate runs executors up to the limit and queues the rest in order", async () => {
  const gate = new WorkspaceGate(2);
  const a = await gate.executor();
  const b = await gate.executor();
  let third: unknown;
  void gate.executor().then((lease) => { third = lease; });
  await tick();
  assert.equal(gate.running, 2);
  assert.equal(gate.queued, 1);
  assert.equal(third, undefined);
  a!.release();
  a!.release(); // A second release must not free another slot.
  await tick();
  assert.ok(third);
  assert.equal(gate.running, 2);
  b!.release();
});

test("checks wait for running executors, and executors queued after a check wait for it", async () => {
  const gate = new WorkspaceGate(4);
  const executor = await gate.executor();
  const order: string[] = [];
  const quiet = gate.quiet().then((lease) => { order.push("check"); return lease; });
  const later = gate.executor().then((lease) => { order.push("later"); return lease; });
  await tick();
  assert.deepEqual(order, []);
  executor!.release();
  const check = await quiet;
  await tick();
  assert.deepEqual(order, ["check"]);
  check!.release();
  (await later)!.release();
  assert.deepEqual(order, ["check", "later"]);
});

test("an aborted waiter leaves the queue and unblocks the next", async () => {
  const gate = new WorkspaceGate(1);
  const held = await gate.executor();
  const controller = new AbortController();
  const cancelled = gate.quiet(controller.signal);
  const next = gate.executor();
  controller.abort();
  assert.equal(await cancelled, undefined);
  held!.release();
  assert.ok(await next);
  assert.equal(gate.queued, 0);
});

test("back-to-back writes in the same millisecond do not count as concurrent", (t) => {
  t.mock.method(Date, "now", () => 1234);
  const gate = new WorkspaceGate(1);
  const first = gate.begin();
  gate.finish(first, ["/w/x"], true);
  const next = gate.begin();
  gate.finish(next, ["/w/x"], false);
  for (const run of [first, next]) {
    assert.deepEqual(gate.overlap(run), { conflicts: [], concurrent: 0, concurrentShell: false });
  }
});

test("overlap names files that concurrent runs both wrote", () => {
  const gate = new WorkspaceGate(2);
  const a = gate.begin();
  const b = gate.begin();
  gate.finish(a, ["/w/x", "/w/y"], false);
  gate.finish(b, ["/w/y", "/w/z"], true);
  assert.deepEqual(gate.overlap(a), { conflicts: ["/w/y"], concurrent: 1, concurrentShell: true });
  gate.reset();
  const c = gate.begin();
  gate.finish(c, ["/w/y"], false);
  assert.deepEqual(gate.overlap(c), { conflicts: [], concurrent: 0, concurrentShell: false });
});
