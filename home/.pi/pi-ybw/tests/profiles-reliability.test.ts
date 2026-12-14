import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import advisorProfile, { ADVISOR_NUDGE_MESSAGE, ASK_ADVISOR } from "../profiles/advisor.ts";
import orchestratorProfile, { DELEGATE, MANAGE_EXECUTORS } from "../profiles/orchestrator.ts";
import { consult } from "../profiles/core/advisor-runtime.ts";
import { Budget } from "../profiles/core/budget.ts";
import { runSessionExecutor, type ExecutorSession, type SessionFactory, type SessionRequest } from "../profiles/core/executor-runtime.ts";
import { HOLD_MS, Outbox } from "../profiles/core/outbox.ts";
import { TaskBoard, TASK_ENTRY_TYPE } from "../profiles/core/task-board.ts";
import { renderTranscript } from "../profiles/core/transcript.ts";
import { scopesOverlap, WorkspaceGate } from "../profiles/core/workspace-gate.ts";
import { createExtensionHarness } from "./helpers/extension.ts";
import { installPrompts } from "./helpers/profile-prompts.ts";

const USAGE = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};

const model = (id: string, reasoning = true) => ({
  id, name: id, provider: "magpie", api: "openai-completions", baseUrl: "", reasoning, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000,
}) as never;

function msg(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
  return { role: "assistant", content, api: "x", provider: "magpie", model: "m", usage: USAGE, stopReason, timestamp: Date.now(), ...(errorMessage ? { errorMessage } : {}) };
}

function scripted(script: Array<(options: any) => AssistantMessage | Promise<AssistantMessage>>) {
  const calls: any[] = [];
  const fn = (_model: unknown, context: unknown, options: any) => {
    calls.push({ context, options });
    const stream = createAssistantMessageEventStream();
    const step = script[Math.min(calls.length - 1, script.length - 1)]!;
    void Promise.resolve(step(options)).then((result) => {
      stream.push({ type: "start", partial: result });
      if (result.stopReason === "error" || result.stopReason === "aborted") stream.push({ type: "error", reason: result.stopReason, error: result });
      else stream.push({ type: "done", reason: result.stopReason as "stop", message: result });
      stream.end(result);
    });
    return stream;
  };
  return { fn, calls };
}

const tempDir = (t: { after(fn: () => void): void }) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-profiles-rel-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("consult retries transient 429/overloaded errors with status updates and flags length truncation", async () => {
  const role = { model: model("strong"), thinking: "high" as const, ref: "magpie/strong" };
  const statuses: Array<string | undefined> = [];
  const flaky = scripted([
    () => msg([], "error", "HTTP 429 rate limit exceeded"),
    () => msg([], "error", "529 server overloaded"),
    () => msg([{ type: "text", text: "partial plan" }], "length"),
  ]);
  const res = await consult({
    streamSimple: flaky.fn as never,
    role,
    systemPrompt: "s",
    prompt: "p",
    maxOutputTokens: 4096,
    timeoutMs: 5_000,
    maxRetries: 2,
    retryBaseMs: 10,
    onStatus: (s) => statuses.push(s),
  });
  assert.equal(res.text, "partial plan");
  assert.equal(res.truncated, true);
  assert.equal(res.attempts, 3);
  assert.equal(res.ledger.total().totalTokens, 45);
  assert.ok(statuses.some((s) => s && /retrying advisor \(2\/3\)/.test(s)));
  assert.ok(statuses.some((s) => s && /retrying advisor \(3\/3\)/.test(s)));
});

test("advisor auto-shrinks context on context_too_long, preserves prior advice in transcript, and supports /advisor + nudge", async (t) => {
  const agentDir = tempDir(t);
  installPrompts(agentDir);
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify({
    advisor: { model: "magpie/strong", thinking: "high", contextChars: 12_000, maxRetries: 0, nudgeAfterFailures: 2 },
  }));
  const sentPrompts: string[] = [];
  const stream = scripted([
    () => msg([], "error", "prompt_too_long: maximum context length exceeded"),
    () => msg([{ type: "text", text: "Use approach B." }]),
    () => msg([{ type: "text", text: "Direct answer." }]),
  ]);
  const harness = createExtensionHarness(((pi: any) => advisorProfile(pi, { agentDir })) as never);
  harness.ctx.modelRegistry.getAll = () => [model("main"), model("strong")];
  harness.ctx.modelRegistry.streamSimple = (m: any, c: any, o: any) => {
    sentPrompts.push(c.messages[0].content);
    return stream.fn(m, c, o);
  };
  harness.ctx.model = model("main");
  harness.ctx.sessionManager.getBranch = () => [
    { type: "message", message: { role: "user", content: "Build feature X" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "prev1", name: ASK_ADVISOR, arguments: { question: "old q" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "prev1", toolName: ASK_ADVISOR, content: [{ type: "text", text: "Earlier advisor answer: try A" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "inflight", name: ASK_ADVISOR, arguments: { question: "new q" } }] } },
  ];

  await harness.emit("session_start", { reason: "startup" });
  await harness.emit("before_agent_start", { systemPromptOptions: {} });

  // Two consecutive tool failures trigger one nudge message.
  await harness.emit("tool_execution_end", { toolName: "bash", isError: true });
  await harness.emit("tool_execution_end", { toolName: "bash", isError: true });
  await harness.emit("tool_execution_end", { toolName: "bash", isError: true });
  const nudges = harness.sent.filter((m) => m.message.customType === ADVISOR_NUDGE_MESSAGE);
  assert.equal(nudges.length, 1);

  // ask_advisor recovers from context_too_long by shrinking context and keeps completed prior advice.
  const res = await harness.tools.get(ASK_ADVISOR).execute("c1", { question: "new q", context: "x".repeat(10_000) }, undefined, undefined, harness.ctx);
  assert.equal(res.isError, undefined);
  assert.match(res.content[0].text, /Use approach B\./);
  assert.equal(sentPrompts.length, 2);
  assert.ok(sentPrompts[1]!.length < sentPrompts[0]!.length);
  assert.match(sentPrompts[0]!, /Earlier advisor answer: try A/);
  assert.doesNotMatch(sentPrompts[0]!, /"question":"new q"/);

  // Direct /advisor command works without charging the per-turn tool budget.
  await harness.command("advisor", "Quick architecture check?");
  assert.match(harness.notices.at(-1)!, /Direct answer\./);
});

test("renderTranscript with skipPendingTool keeps completed consultations and omits in-flight call", () => {
  const rendered = renderTranscript([
    { type: "message", message: { role: "user", content: "task" } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "done1", name: ASK_ADVISOR, arguments: { question: "q1" } }] } },
    { type: "message", message: { role: "toolResult", toolCallId: "done1", toolName: ASK_ADVISOR, content: [{ type: "text", text: "ans1" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", id: "pending1", name: ASK_ADVISOR, arguments: { question: "q2" } }] } },
  ], 10_000, { skipPendingTool: ASK_ADVISOR });
  assert.match(rendered, /q1/);
  assert.match(rendered, /ans1/);
  assert.doesNotMatch(rendered, /q2/);
});

test("Budget enforces optional maxCallsPerSession across turns", () => {
  const budget = new Budget({ maxCallsPerTurn: 2, maxCallsPerSession: 2 });
  const a = budget.reserveAdvisor();
  assert.ok(a.ok);
  a.reservation.commit();
  budget.startRun();
  const b = budget.reserveAdvisor();
  assert.ok(b.ok);
  b.reservation.commit();
  budget.startRun();
  const c = budget.reserveAdvisor();
  assert.equal(c.ok, false);
  assert.match(!c.ok ? c.reason : "", /session limit reached/);
});

test("WorkspaceGate serializes overlapping declared file scopes while allowing disjoint scopes in parallel", async () => {
  assert.equal(scopesOverlap(["src/a.ts"], ["src/b.ts"]), false);
  assert.equal(scopesOverlap(["src/auth/"], ["src/auth/jwt.ts"]), true);

  const gate = new WorkspaceGate(3);
  const first = await gate.executor(undefined, ["src/auth/"]);
  assert.ok(first);

  let overlappingGranted = false;
  const overlappingPromise = gate.executor(undefined, ["src/auth/login.ts"]).then((lease) => {
    overlappingGranted = true;
    return lease;
  });
  const disjoint = await gate.executor(undefined, ["src/ui/button.ts"]);
  assert.ok(disjoint, "disjoint scope starts immediately alongside first");
  await new Promise((r) => setImmediate(r));
  assert.equal(overlappingGranted, false, "overlapping scope waits while src/auth/ is active");

  first.release();
  const overlapping = await overlappingPromise;
  assert.ok(overlapping);
  assert.equal(overlappingGranted, true);
  disjoint.release();
  overlapping.release();
});

test("Outbox preserves messages if coordinator turns busy during hold or send throws", async () => {
  let busy = false;
  let shouldThrow = true;
  const delivered: string[] = [];
  const outbox = new Outbox<number>((m) => {
    if (shouldThrow) throw new Error("transient send failure");
    delivered.push(m.content);
  }, () => busy);

  outbox.add("bg-1", 1);
  busy = true;
  await new Promise((r) => setTimeout(r, HOLD_MS + 30));
  assert.equal(delivered.length, 0, "does not flush when coordinator became busy");
  assert.equal(outbox.size, 1);

  outbox.onTurnEnd("stop");
  assert.equal(delivered.length, 0);
  assert.equal(outbox.size, 1, "re-queues item when send throws");

  shouldThrow = false;
  outbox.onTurnEnd("stop");
  assert.deepEqual(delivered, ["bg-1"]);
  assert.equal(outbox.size, 0);
  outbox.dispose();
});

test("Outbox retries automatically after send throws and dispose cancels pending retry timers", async () => {
  // 1) Transient throw re-arms retry timer and delivers automatically without any external trigger.
  let attempts = 0;
  const delivered: string[] = [];
  const outbox = new Outbox<number>((m) => {
    attempts += 1;
    if (attempts === 1) throw new Error("transient send failure");
    delivered.push(m.content);
  }, () => false, { holdMs: 10, retryBaseMs: 25, maxRetries: 5 });

  outbox.add("bg-retry", 1);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(attempts, 1, "initial flush attempted and failed");
  assert.equal(delivered.length, 0);
  assert.equal(outbox.size, 1, "item stays queued for automatic retry");

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(attempts, 2, "retry timer fired automatically");
  assert.deepEqual(delivered, ["bg-retry"]);
  assert.equal(outbox.size, 0);
  outbox.dispose();

  // 2) dispose() cancels pending retry timer so no further send attempts occur.
  let disposedAttempts = 0;
  const disposedOutbox = new Outbox<number>(() => {
    disposedAttempts += 1;
    throw new Error("still failing");
  }, () => false, { holdMs: 10, retryBaseMs: 30, maxRetries: 5 });

  disposedOutbox.add("bg-cancel", 2);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(disposedAttempts, 1);
  assert.equal(disposedOutbox.size, 1);

  disposedOutbox.dispose();
  assert.equal(disposedOutbox.size, 0);
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(disposedAttempts, 1, "dispose must cancel pending retry timer");
});

test("runSessionExecutor aborts stalled executors via idleTimeoutMs and detects out-of-scope edits", async () => {
  let aborted = false;
  const stallFactory: SessionFactory = {
    async create() {
      const listeners = new Set<(e: any) => void>();
      return {
        messages: [],
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        async prompt() {
          await new Promise<void>((resolve) => {
            const check = setInterval(() => { if (aborted) { clearInterval(check); resolve(); } }, 5);
          });
        },
        async steer() {},
        async abort() { aborted = true; },
        dispose() {},
      } as ExecutorSession;
    },
  };
  const stalled = await runSessionExecutor({
    sessions: stallFactory,
    role: { model: model("cheap", false), thinking: "off", ref: "magpie/cheap" },
    cwd: "/w",
    systemPrompt: "s",
    task: "hang",
    maxTurns: 5,
    timeoutMs: 5_000,
    idleTimeoutMs: 40,
  });
  assert.equal(stalled.status, "limit_reached");
  assert.match(stalled.stopReason ?? "", /stalled with no activity/);

  const scopeFactory: SessionFactory = {
    async create() {
      const listeners = new Set<(e: any) => void>();
      const messages: any[] = [];
      return {
        messages,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        async prompt() {
          for (const l of listeners) l({ type: "tool_execution_start", toolCallId: "1", toolName: "edit", args: { path: "src/other.ts" } });
          for (const l of listeners) l({ type: "tool_execution_end", toolCallId: "1", toolName: "edit", result: "", isError: false });
          const reply = msg([{ type: "text", text: "done" }]);
          messages.push(reply);
          for (const l of listeners) l({ type: "message_end", message: reply });
          for (const l of listeners) l({ type: "turn_end", message: reply, toolResults: [] });
        },
        async steer() {},
        async abort() {},
        dispose() {},
      } as ExecutorSession;
    },
  };
  const scoped = await runSessionExecutor({
    sessions: scopeFactory,
    role: { model: model("cheap", false), thinking: "off", ref: "magpie/cheap" },
    cwd: "/w",
    systemPrompt: "s",
    task: "edit a",
    maxTurns: 5,
    timeoutMs: 5_000,
    declaredFiles: ["src/a.ts"],
  });
  assert.deepEqual(scoped.outOfScopeFiles, ["/w/src/other.ts"]);
});

test("runSessionExecutor resets idleTimeoutMs on tool_execution_update activity", async () => {
  let aborted = false;
  const streamingFactory: SessionFactory = {
    async create() {
      const listeners = new Set<(e: any) => void>();
      const messages: any[] = [];
      return {
        messages,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        async prompt() {
          for (const l of listeners) l({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "train.py" } });
          for (let i = 0; i < 6; i += 1) {
            await new Promise((resolve) => setTimeout(resolve, 15));
            if (aborted) return;
            for (const l of listeners) {
              l({ type: "tool_execution_update", toolCallId: "t1", toolName: "bash", args: { command: "train.py" }, partialResult: `epoch ${i}` });
            }
          }
          for (const l of listeners) l({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", result: "done", isError: false });
          const reply = msg([{ type: "text", text: "training finished" }]);
          messages.push(reply);
          for (const l of listeners) l({ type: "message_end", message: reply });
          for (const l of listeners) l({ type: "turn_end", message: reply, toolResults: [] });
        },
        async steer() {},
        async abort() { aborted = true; },
        dispose() {},
      } as ExecutorSession;
    },
  };
  const run = await runSessionExecutor({
    sessions: streamingFactory,
    role: { model: model("cheap", false), thinking: "off", ref: "magpie/cheap" },
    cwd: "/w",
    systemPrompt: "s",
    task: "long train",
    maxTurns: 0,
    timeoutMs: 0,
    idleTimeoutMs: 40,
  });
  assert.equal(aborted, false);
  assert.equal(run.status, "completed");
  assert.equal(run.summary, "training finished");
});

test("runSessionExecutor steers at consecutive tool error threshold, resets on success, and aborts on next error", async () => {
  const runSequence = async (sequence: Array<{ tool: string; isError: boolean }>, maxConsecutiveToolErrors = 2) => {
    const steers: string[] = [];
    let aborted = false;
    const factory: SessionFactory = {
      async create() {
        const listeners = new Set<(e: any) => void>();
        const messages: any[] = [];
        return {
          messages,
          subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
          async prompt() {
            for (let i = 0; i < sequence.length; i += 1) {
              if (aborted) break;
              const step = sequence[i]!;
              const id = `c${i}`;
              for (const l of listeners) l({ type: "tool_execution_start", toolCallId: id, toolName: step.tool, args: {} });
              for (const l of listeners) l({ type: "tool_execution_end", toolCallId: id, toolName: step.tool, result: step.isError ? "err" : "ok", isError: step.isError });
            }
            if (!aborted) {
              const reply = msg([{ type: "text", text: "recovered" }]);
              messages.push(reply);
              for (const l of listeners) l({ type: "message_end", message: reply });
              for (const l of listeners) l({ type: "turn_end", message: reply, toolResults: [] });
            }
          },
          async steer(text) { steers.push(text); },
          async abort() { aborted = true; },
          dispose() {},
        } as ExecutorSession;
      },
    };
    const run = await runSessionExecutor({
      sessions: factory,
      role: { model: model("cheap", false), thinking: "off", ref: "magpie/cheap" },
      cwd: "/w",
      systemPrompt: "s",
      task: "t",
      maxTurns: 0,
      timeoutMs: 0,
      idleTimeoutMs: 0,
      maxConsecutiveToolErrors,
    });
    return { run, steers, aborted };
  };

  // A success resets the counter so later errors do not trip the breaker.
  const reset = await runSequence([
    { tool: "bash", isError: true },
    { tool: "bash", isError: true },
    { tool: "read", isError: false },
    { tool: "bash", isError: true },
    { tool: "bash", isError: true },
  ], 2);
  assert.equal(reset.aborted, false);
  assert.equal(reset.run.status, "completed");
  assert.equal(reset.steers.length, 2);

  // Hitting threshold steers once, and one more consecutive error aborts with the expected reason.
  const breached = await runSequence([
    { tool: "bash", isError: true },
    { tool: "bash", isError: true },
    { tool: "bash", isError: true },
    { tool: "read", isError: false },
  ], 2);
  assert.equal(breached.aborted, true);
  assert.equal(breached.steers.length, 1);
  assert.match(breached.steers[0]!, /2 consecutive tool errors/);
  assert.equal(breached.run.status, "failed");
  assert.equal(breached.run.stopReason, "stopped after 3 consecutive tool errors (last: bash)");
});

test("TaskBoard tracks dependencies, auto-unblocks downstream tasks, and rehydrates from session branch", () => {
  const board = new TaskBoard();
  const t1 = board.create({ title: "Design API", files: ["src/api.ts"] });
  const t2 = board.create({ title: "Write tests", dependsOn: [t1.id] });
  assert.equal(board.effectiveStatus(t1), "pending");
  assert.equal(board.effectiveStatus(t2), "blocked");
  assert.deepEqual(board.ready().map((t) => t.id), ["T1"]);

  const { unblocked } = board.update(t1.id, { status: "completed", note: "verified" });
  assert.deepEqual(unblocked.map((t) => t.id), ["T2"]);
  assert.equal(board.effectiveStatus(board.get(t2.id)!), "pending");

  const restored = new TaskBoard();
  restored.rehydrate([{ type: "custom", customType: TASK_ENTRY_TYPE, data: { tasks: board.snapshot() } }]);
  assert.equal(restored.list().length, 2);
  assert.equal(restored.get("T1")?.status, "completed");
});

test("pi-orchestrator supports readonly mode, verify:[], manage_executors task board, and /profile reload", async (t) => {
  const agentDir = tempDir(t);
  installPrompts(agentDir);
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify({
    orchestrator: { executor: { model: "magpie/cheap", maxParallel: 2 } },
    verification: { commands: { ok: [process.execPath, "-e", "process.exit(0)"] } },
  }));
  const requests: SessionRequest[] = [];
  const factory: SessionFactory = {
    async create(req) {
      requests.push(req);
      const listeners = new Set<(e: any) => void>();
      const messages: any[] = [];
      return {
        messages,
        sessionId: `sess-${requests.length}`,
        subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); },
        async prompt(text) {
          messages.push({ role: "user", content: text, timestamp: 0 });
          const reply = msg([{ type: "text", text: `ok: ${text}` }]);
          messages.push(reply);
          for (const l of listeners) l({ type: "message_end", message: reply });
          for (const l of listeners) l({ type: "turn_end", message: reply, toolResults: [] });
        },
        async steer() {},
        async abort() {},
        dispose() {},
      } as ExecutorSession;
    },
  };
  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir, sessions: () => factory })) as never);
  harness.ctx.modelRegistry.getAll = () => [model("cheap", false), model("strong")];
  harness.ctx.model = model("strong");
  await harness.emit("session_start", { reason: "startup" });

  // Create dependent tasks via manage_executors.
  const manage = harness.tools.get(MANAGE_EXECUTORS);
  const delegate = harness.tools.get(DELEGATE);
  await manage.execute("m1", { action: "task_create", title: "Explore codebase" }, undefined, undefined, harness.ctx);
  await manage.execute("m2", { action: "task_create", title: "Implement fix", dependsOn: ["T1"] }, undefined, undefined, harness.ctx);

  // Run T1 in readonly mode: read-only tools, no checks, auto-unblocks T2.
  const ro = await delegate.execute("d1", { task: "find foo", mode: "readonly", taskId: "T1" }, undefined, undefined, harness.ctx);
  assert.deepEqual(requests[0]!.tools, ["read", "grep", "find", "ls"]);
  assert.match(ro.content[0].text, /Unblocked tasks: \[T2\] Implement fix/);
  assert.doesNotMatch(ro.content[0].text, /Check ok/);

  // Explicit verify: [] in edit mode skips checks cleanly.
  const skip = await delegate.execute("d2", { task: "quick edit", verify: [] }, undefined, undefined, harness.ctx);
  assert.doesNotMatch(skip.content[0].text, /Check ok/);

  // manage_executors task_list shows the updated board.
  const listed = await manage.execute("m3", { action: "task_list" }, undefined, undefined, harness.ctx);
  assert.match(listed.content[0].text, /✓ \[T1\] Explore codebase \(completed\)/);
  assert.match(listed.content[0].text, /○ \[T2\] Implement fix \(pending\)/);

  // /profile reload picks up edited config.
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify({
    orchestrator: { executor: { model: "magpie/strong", maxParallel: 3 } },
  }));
  await harness.command("profile", "reload");
  assert.match(harness.notices.at(-1)!, /Reloaded .*profiles\/config\.json/);
  assert.match(harness.notices.at(-1)!, /magpie\/strong/);
  assert.match(harness.notices.at(-1)!, /unlimited turns, timeout unlimited \(idle 900s\)/);
  assert.match(harness.notices.at(-1)!, /3 in parallel/);
  assert.equal("maxTurns" in (delegate.parameters.properties ?? {}), false, "delegate_executor does not expose maxTurns to coordinator");
  assert.equal("idleTimeoutMs" in (delegate.parameters.properties ?? {}), true, "delegate_executor exposes optional idleTimeoutMs override");
});

test("executor codemode inherits settings.json defaultTools, honors explicit overrides, and preserves readonly isolation", async (t) => {
  const { parseConfig, resolveExecutorCodemode } = await import("../profiles/core/config.ts");
  const { piSessionFactory } = await import("../profiles/core/executor-session.ts");
  const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");

  const agentDir = tempDir(t);
  // 1) No settings.json -> false by default; explicit true/false overrides.
  assert.equal(resolveExecutorCodemode(undefined, agentDir), false);
  assert.equal(resolveExecutorCodemode(true, agentDir), true);
  assert.equal(resolveExecutorCodemode(false, agentDir), false);

  // 2) Inherits from settings.json defaultTools (+codemode / codemode / -codemode).
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode"] }));
  assert.equal(resolveExecutorCodemode(undefined, agentDir), true);
  assert.equal(resolveExecutorCodemode(false, agentDir), false, "explicit false overrides settings.json");
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["read", "codemode"] }));
  assert.equal(resolveExecutorCodemode(undefined, agentDir), true);
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultTools: ["+codemode", "-codemode"] }));
  assert.equal(resolveExecutorCodemode(undefined, agentDir), false);

  // 3) parseConfig reads orchestrator.executor.codemode cleanly.
  assert.equal(parseConfig({ orchestrator: { executor: { codemode: true } } }).config.orchestrator.executor.codemode, true);
  assert.equal(parseConfig({ orchestrator: { executor: { codemode: false } } }).config.orchestrator.executor.codemode, false);
  assert.equal(parseConfig({}).config.orchestrator.executor.codemode, undefined);

  // 4) Real piSessionFactory activates codemode in edit and readonly modes without leaking write tools in readonly mode.
  const cwd = tempDir(t);
  const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  const factory = piSessionFactory({ modelRegistry: { runtime } as never });
  const role = { ref: "magpie/cheap", model: model("cheap", false), thinking: "off" as const };

  const editSession = await factory.create({
    cwd, role, systemPrompt: "test", tools: ["read", "bash", "edit", "write", "codemode"], codemode: true, persistSession: false,
  }) as any;
  t.after(() => editSession.dispose());
  const editActive: string[] = editSession.getActiveToolNames();
  assert.ok(editActive.includes("codemode"), `expected codemode in edit tools: ${editActive.join(", ")}`);
  for (const name of ["read", "bash", "edit", "write"]) assert.ok(editActive.includes(name));

  const roSession = await factory.create({
    cwd, role, systemPrompt: "test", tools: ["read", "grep", "find", "ls", "codemode"], codemode: true, persistSession: false,
  }) as any;
  t.after(() => roSession.dispose());
  const roActive: string[] = roSession.getActiveToolNames();
  const roCallable: string[] = roSession.getCallableToolNames();
  assert.ok(roActive.includes("codemode"), `expected codemode in readonly tools: ${roActive.join(", ")}`);
  for (const name of ["read", "grep", "find", "ls"]) {
    assert.ok(roActive.includes(name));
    assert.ok(roCallable.includes(name));
  }
  for (const forbidden of ["bash", "edit", "write"]) {
    assert.ok(!roActive.includes(forbidden), `readonly active tools must not include ${forbidden}`);
    assert.ok(!roCallable.includes(forbidden), `readonly callable tools must not include ${forbidden}`);
  }

  const offSession = await factory.create({
    cwd, role, systemPrompt: "test", tools: ["read", "bash", "edit", "write"], codemode: false, persistSession: false,
  }) as any;
  t.after(() => offSession.dispose());
  assert.ok(!offSession.getActiveToolNames().includes("codemode"));
});

test("orchestrator cache warm injects missing promptCache, overrides cache_warming_decision, preserves existing TTL, and toggles via /warm", async (t) => {
  const { parseConfig } = await import("../profiles/core/config.ts");
  assert.equal(parseConfig({}).config.orchestrator.coordinator.cacheWarm, true);
  assert.equal(parseConfig({}).config.orchestrator.coordinator.cacheWarmTtlSec, 300);
  assert.equal(parseConfig({}).config.orchestrator.coordinator.cacheWarmMaxActiveSec, 5_400);
  assert.equal(parseConfig({ orchestrator: { coordinator: { cacheWarm: false, cacheWarmTtlSec: 600, cacheWarmMaxActiveSec: 0 } } }).config.orchestrator.coordinator.cacheWarm, false);
  assert.equal(parseConfig({ orchestrator: { coordinator: { cacheWarmTtlSec: 600 } } }).config.orchestrator.coordinator.cacheWarmTtlSec, 600);
  assert.equal(parseConfig({ orchestrator: { coordinator: { cacheWarmMaxActiveSec: 0 } } }).config.orchestrator.coordinator.cacheWarmMaxActiveSec, 0);
  assert.equal(parseConfig({ orchestrator: { coordinator: { cacheWarmMaxActiveSec: 7_200 } } }).config.orchestrator.coordinator.cacheWarmMaxActiveSec, 7_200);

  const agentDir = tempDir(t);
  installPrompts(agentDir);
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify({
    orchestrator: { executor: { model: "magpie/cheap" } },
  }));

  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir })) as never);
  const customModel: any = { ...(model("opus") as Record<string, unknown>), promptCache: undefined };
  const presetModel: any = { ...(model("preset") as Record<string, unknown>), promptCache: { short: 900 } };
  harness.ctx.model = customModel;

  // On session_start, missing promptCache.short is injected in memory (300s default).
  await harness.emit("session_start", { reason: "startup" });
  assert.deepEqual(customModel.promptCache, { short: 300 });
  const noticesBeforeWarm = harness.notices.length;
  const warmDecision = await harness.emit("cache_warming_decision", { action: "stop", warmCost: 0, missCost: 0, continuationProbability: 0.15 });
  assert.ok(warmDecision.some((r: any) => r?.action === "warm"));
  assert.equal(harness.notices.length, noticesBeforeWarm, "cache_warming_decision does not emit noisy notify tips");

  // Existing promptCache.short is never overwritten.
  harness.ctx.model = presetModel;
  await harness.emit("model_select");
  assert.deepEqual(presetModel.promptCache, { short: 900 });

  // /warm off restores injected promptCache and returns { action: "stop" }.
  harness.ctx.model = customModel;
  await harness.command("warm", "off");
  assert.equal(customModel.promptCache, undefined);
  assert.deepEqual(presetModel.promptCache, { short: 900 }, "existing promptCache is untouched on restore");
  assert.match(harness.notices.at(-1)!, /Cache warming: off/);
  const stopDecision = await harness.emit("cache_warming_decision", { action: "warm", warmCost: 0, missCost: 0, continuationProbability: 1 });
  assert.ok(stopDecision.some((r: any) => r?.action === "stop"));

  // /warm (no args) toggles back on and re-injects promptCache.short.
  await harness.command("warm");
  assert.deepEqual(customModel.promptCache, { short: 300 });
  assert.match(harness.notices.at(-1)!, /Cache warming: on \(5m TTL, ~4m30s refresh, active cap 1h30m\)/);

  // /warm status reports without toggling.
  await harness.command("warm", "status");
  assert.match(harness.notices.at(-1)!, /Cache warming: on \(5m TTL, ~4m30s refresh, active cap 1h30m\)/);
  assert.deepEqual(customModel.promptCache, { short: 300 });
});

test("orchestrator cache warm fallback extends past Pi's 30m cap only with active executors, avoids double-fire, honors cap, and cancels cleanly", async () => {
  const { installOrchestratorCacheWarm, formatTtl } = await import("../profiles/core/cache-warm.ts");
  assert.equal(formatTtl(5_400), "1h30m");
  assert.equal(formatTtl(3_600), "1h");
  assert.equal(formatTtl(300), "5m");

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const sampleMessages = [
    { role: "system", content: "You are orchestrator." },
    { role: "user", content: [{ type: "text", text: "Run long executor" }], timestamp: 1 },
  ];

  // Helper to build a lightweight mock ExtensionAPI + ctx for cache-warm fallback tests.
  function makeWarmHarness(opts: {
    active: () => boolean;
    maxActiveSec: () => number;
    now: () => number;
    delayMs?: number;
    bufferMs?: number;
    onStream?: (call: { model: any; context: any; options: any }) => Promise<void>;
  }) {
    const calls: Array<{ model: any; context: any; options: any }> = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const commands = new Map<string, { handler: (args: string, ctx: any) => Promise<void> }>();
    const notices: string[] = [];
    const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 300 } };

    const pi: any = {
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand(name: string, cmd: any) {
        commands.set(name, cmd);
      },
      getThinkingLevel: () => "medium",
      getSettings: () => ({ thinkingBudgets: { medium: 4096 } }),
    };

    const ctx: any = {
      model: m,
      sessionManager: { getSessionId: () => "sess-warm-1" },
      modelRegistry: {
        streamSimple(reqModel: any, context: any, reqOpts: any) {
          const entry = { model: reqModel, context, options: reqOpts };
          calls.push(entry);
          return {
            result: () => (opts.onStream ? opts.onStream(entry) : Promise.resolve({})),
          };
        },
      },
      ui: { notify: (msg: string) => notices.push(msg) },
    };

    const ctrl = installOrchestratorCacheWarm(pi, {
      enabled: () => true,
      ttlSec: () => 300,
      maxActiveSec: opts.maxActiveSec,
      hasActiveExecutors: opts.active,
      now: opts.now,
      fallbackDelayMs: opts.delayMs ?? 30,
      fallbackBufferMs: opts.bufferMs ?? 15,
    });

    const emit = async (event: string, payload: any = {}) => {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    };
    const command = async (name: string, args = "") => {
      await commands.get(name)!.handler(args, ctx);
    };

    return { ctrl, calls, notices, ctx, emit, command };
  }

  // 1) No double-firing while Pi's built-in cache_warming_decision keeps arriving.
  {
    let clock = 1_000;
    const h = makeWarmHarness({ active: () => true, maxActiveSec: () => 5_400, now: () => clock, delayMs: 30, bufferMs: 20 });
    await h.emit("context_with_system", { messages: sampleMessages });
    await h.emit("agent_end", { messages: sampleMessages });
    for (let i = 0; i < 4; i++) {
      await sleep(25);
      clock += 270_000;
      await h.emit("cache_warming_decision", { action: "warm" });
    }
    assert.equal(h.calls.length, 0, "must not double-fire while built-in CacheWarmer emits decisions");

    // Once Pi's built-in warmer stops (after 30m idle cap), fallback fires after delay + buffer.
    clock += 275_000;
    await sleep(65);
    assert.ok(h.calls.length >= 1, "fallback must fire after built-in warmer stops");
    assert.equal(h.notices.length, 0, "fallback keep-alive stays silent");
    const first = h.calls[0]!;
    assert.equal(first.model, h.ctx.model);
    assert.equal(first.options.maxTokens, 1);
    assert.equal(first.options.disableContinuation, true);
    assert.equal(first.options.maxRetries, 0);
    assert.equal(first.options.sessionId, "sess-warm-1");
    assert.equal(first.options.reasoning, "medium");
    assert.deepEqual(first.options.thinkingBudgets, { medium: 4096 });
    assert.ok(first.context.messages.length >= 1, "normalized context preserves messages");
    h.ctrl.dispose();
  }

  // 2) Rescues silent drops within 30m idle even when hasActiveExecutors() is false, then stops at 30m.
  {
    let clock = 1_000;
    const h = makeWarmHarness({ active: () => false, maxActiveSec: () => 5_400, now: () => clock, delayMs: 20, bufferMs: 10 });
    await h.emit("context_with_system", { messages: sampleMessages });
    await h.emit("agent_end", { messages: sampleMessages });
    await sleep(60);
    assert.ok(h.calls.length >= 1, "fallback must rescue silent drops within 30m idle even without active executors");

    const countBeforeCap = h.calls.length;
    clock = 1_000 + 30 * 60_000; // reached 30m idle cap without active executors
    await sleep(60);
    assert.equal(h.calls.length, countBeforeCap, "fallback must stop at 30m idle when no executors are active");
    assert.equal(h.ctrl.snapshot().stopReason, "30m idle cap reached");
    h.ctrl.dispose();
  }

  // 3) Stops once cacheWarmMaxActiveSec (1h30m = 5400s) is reached.
  {
    let clock = 1_000;
    const h = makeWarmHarness({ active: () => true, maxActiveSec: () => 5_400, now: () => clock, delayMs: 20, bufferMs: 10 });
    await h.emit("context_with_system", { messages: sampleMessages });
    await h.emit("agent_end", { messages: sampleMessages });
    clock = 1_000 + 5_400_000; // reached 1h30m cap
    await sleep(55);
    assert.equal(h.calls.length, 0, "fallback must stop once maxActiveSec is reached");
    h.ctrl.dispose();
  }

  // 4) Cancels timer and aborts in-flight warm on agent_start, /warm off, and session_shutdown.
  for (const trigger of ["agent_start", "warm_off", "session_shutdown"] as const) {
    let clock = 1_000;
    let capturedSignal: AbortSignal | undefined;
    let releaseStream: (() => void) | undefined;
    const h = makeWarmHarness({
      active: () => true,
      maxActiveSec: () => 5_400,
      now: () => clock,
      delayMs: 15,
      bufferMs: 5,
      onStream: ({ options }) => new Promise<void>((resolve) => {
        capturedSignal = options.signal;
        releaseStream = resolve;
        options.signal?.addEventListener("abort", () => resolve(), { once: true });
      }),
    });
    await h.emit("context_with_system", { messages: sampleMessages });
    await h.emit("agent_end", { messages: sampleMessages });
    await sleep(35);
    assert.equal(h.calls.length, 1, `expected in-flight fallback call before ${trigger}`);
    assert.equal(capturedSignal?.aborted, false);

    if (trigger === "agent_start") await h.emit("agent_start");
    else if (trigger === "warm_off") await h.command("warm", "off");
    else await h.emit("session_shutdown");

    assert.equal(capturedSignal?.aborted, true, `${trigger} must abort in-flight fallback warm`);
    releaseStream?.();
    await sleep(45);
    assert.equal(h.calls.length, 1, `${trigger} must not schedule further fallback warms`);
    h.ctrl.dispose();
  }
});

test("cache warm fallback does not arm during slow LLM turns, waits past builtin grace window, and strips hidden declarations to match run.context", async (t) => {
  const { installOrchestratorCacheWarm } = await import("../profiles/core/cache-warm.ts");
  const { getCurrentTools } = await import("@earendil-works/pi-ai");
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  // 1) Slow LLM turn after context_with_system does not arm fallback until agent_end,
  //    and defaultBufferMs for 280s TTL waits past Pi's 14s refreshDeadlineMissed grace window (~267.4s).
  {
    let clock = 10_000;
    const calls: Array<{ context: any }> = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } };
    const pi: any = {
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
    };
    const ctx: any = {
      model: m,
      sessionManager: { getSessionId: () => "sess-slow-turn" },
      modelRegistry: {
        streamSimple(_m: any, context: any) {
          calls.push({ context });
          return { result: () => Promise.resolve({ stopReason: "stop", usage: { cacheRead: 100, cacheWrite: 0, cost: { total: 0 } } }) };
        },
      },
    };
    const ctrl = installOrchestratorCacheWarm(pi, {
      enabled: () => true,
      ttlSec: () => 280,
      now: () => clock,
    });
    const emit = async (event: string, payload: any = {}) => {
      const results: any[] = [];
      for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, ctx));
      return results;
    };

    await emit("context_with_system", {
      messages: [{ role: "system", content: "sys" }, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
    });
    assert.equal(ctrl.snapshot().nextWarmAt, undefined, "fallback must NOT be armed before agent_end");
    await sleep(25);
    assert.equal(calls.length, 0, "fallback must not fire while LLM turn is still running");

    clock += 16_000; // 16s LLM turn finishes
    await emit("agent_end", { messages: [] });
    const nextWarmAt = ctrl.snapshot().nextWarmAt;
    assert.ok(nextWarmAt !== undefined, "fallback must be armed on agent_end");
    const waitMs = nextWarmAt - clock;
    // For 280s TTL: delayMs = 252s, Pi grace = 14s (266s), buffer = 15.4s -> waitMs = 267.4s (< 280s).
    assert.ok(waitMs > 252_000 + 14_000, `expected waitMs (${waitMs}) > 266_000ms (past Pi 14s grace window)`);
    assert.ok(waitMs < 280_000, `expected waitMs (${waitMs}) < 280_000ms (before TTL expiry)`);

    // Built-in cache_warming_decision pushes fallback back without double-firing.
    clock += 252_000;
    const decisions = await emit("cache_warming_decision", { action: "stop" });
    assert.ok(decisions.some((r) => r?.action === "warm"));
    assert.equal(calls.length, 0);
    ctrl.dispose();
  }

  // 2) buildReplayContext strips hidden declarations (e.g. codemode: only) so replay context matches Pi's run.context.
  {
    const calls: Array<{ context: any }> = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } };
    const readTool = { name: "read", description: "Read", parameters: { type: "object" } };
    const grepTool = { name: "grep", description: "Grep", parameters: { type: "object" } };
    const codemodeTool = { name: "codemode", description: "Run code", parameters: { type: "object" } };

    const pi: any = {
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      getAllTools: () => [readTool, grepTool, codemodeTool],
      getActiveTools: () => ["read", "grep", "codemode"],
    };
    const ctx: any = {
      model: m,
      sessionManager: { getSessionId: () => "sess-prefix" },
      modelRegistry: {
        streamSimple(_m: any, context: any) {
          calls.push({ context });
          return { result: () => Promise.resolve({ stopReason: "stop", usage: { cacheRead: 189_715, cacheWrite: 0, cost: { total: 0 } } }) };
        },
      },
    };
    const ctrl = installOrchestratorCacheWarm(pi, {
      enabled: () => true,
      ttlSec: () => 280,
      fallbackDelayMs: 25,
      fallbackBufferMs: 5,
    });
    const emit = async (event: string, payload: any = {}) => {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    };

    await emit("before_agent_start", {
      type: "before_agent_start",
      systemPromptOptions: { hiddenTools: ["read", "grep"] },
    });
    // context_with_system sees unprojected messages (before _installHiddenDeclarationsProjection strips read & grep).
    await emit("context_with_system", {
      messages: [
        { role: "system", content: "sys", toolsAdded: [readTool, grepTool, codemodeTool], timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
      ],
    });
    await emit("agent_end", { messages: [] });
    await sleep(40);

    assert.equal(calls.length, 1);
    const replayedTools = getCurrentTools(calls[0]!.context.messages).map((t: any) => t.name);
    assert.deepEqual(replayedTools, ["codemode"], "hidden declarations must be stripped to match Pi's run.context");
    ctrl.dispose();
  }

  // 3) Fast upstream (rtt = 3s <= 10s): watchdog at T_decide + delayMs defers to T_done + delayMs + bufferMs and does not double-fire when builtin fires at T_done + delayMs.
  {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let clock = 10_000;
      const calls: Array<{ context: any }> = [];
      const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
      const entries: any[] = [];
      const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } };
      const pi: any = {
        on(event: string, fn: any) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerCommand() {},
      };
      const ctx: any = {
        model: m,
        sessionManager: {
          getSessionId: () => "sess-fast-upstream",
          getEntries: () => entries,
        },
        modelRegistry: {
          streamSimple(_m: any, context: any) {
            calls.push({ context });
            return { result: () => Promise.resolve({ stopReason: "stop", usage: { cacheRead: 41_275, cacheWrite: 0, cost: { total: 0 } } }) };
          },
        },
      };
      const ctrl = installOrchestratorCacheWarm(pi, {
        enabled: () => true,
        ttlSec: () => 280,
        now: () => clock,
      });
      const emit = async (event: string, payload: any = {}) => {
        const results: any[] = [];
        for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, ctx));
        return results;
      };

      await emit("context_with_system", {
        messages: [{ role: "system", content: "sys" }, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      });
      await emit("agent_end", { messages: [] });

      // Builtin cache_warming_decision fires at T_decide = 10_000; HTTP finishes 3s later at T_done = 13_000 (rtt = 3_000 <= 10_000).
      await emit("cache_warming_decision", { action: "warm" });
      assert.equal(ctrl.snapshot().nextWarmAt, 10_000 + 252_000, "watchdog scheduled at T_decide + delayMs");
      const persistedTs = 13_000;
      entries.push({
        type: "usage",
        kind: "cache_warm",
        timestamp: new Date(persistedTs).toISOString(),
        usage: { cacheRead: 41_275, cacheWrite: 0, cost: { total: 0.001 } },
      });

      // Wake watchdog at T_decide + delayMs (262_000).
      clock = 10_000 + 252_000;
      t.mock.timers.tick(252_000);
      await Promise.resolve();
      assert.equal(calls.length, 0, "fast upstream (rtt=3s) must NOT fire fallback at T_decide + delayMs");
      assert.equal(ctrl.snapshot().lastWarmAt, persistedTs);
      assert.equal(
        ctrl.snapshot().nextWarmAt,
        persistedTs + 252_000 + 15_400,
        "fast upstream must defer watchdog to T_done + delayMs + bufferMs",
      );

      // Builtin fires normally at T_done + delayMs (265_000), pushing watchdog forward without double-firing.
      clock = persistedTs + 252_000;
      const decisions = await emit("cache_warming_decision", { action: "warm" });
      assert.ok(decisions.some((r) => r?.action === "warm"));
      assert.equal(calls.length, 0, "must not double-fire when builtin fires normally at T_done + delayMs");
      ctrl.dispose();
    } finally {
      t.mock.timers.reset();
    }
  }

  // 4) Slow upstream (rtt = 56s > 10s): watchdog fires RTT-compensated warm immediately at 252s, suppresses builtin's stale 308s decision, and anchors next warm to thisWarmStartAt + delayMs.
  {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    try {
      let clock = 10_000;
      const calls: Array<{ context: any }> = [];
      const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
      const entries: any[] = [];
      const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } };
      const pi: any = {
        on(event: string, fn: any) {
          const list = handlers.get(event) ?? [];
          list.push(fn);
          handlers.set(event, list);
        },
        registerCommand() {},
      };
      const ctx: any = {
        model: m,
        sessionManager: {
          getSessionId: () => "sess-slow-upstream",
          getEntries: () => entries,
        },
        modelRegistry: {
          streamSimple(_m: any, context: any) {
            calls.push({ context });
            return {
              result: () => {
                clock += 2_000; // 2s HTTP response for the compensated warm
                return Promise.resolve({
                  stopReason: "stop",
                  provider: "magpie",
                  model: "opus",
                  usage: { cacheRead: 41_275, cacheWrite: 0, cost: { total: 0.001 } },
                });
              },
            };
          },
        },
      };
      const ctrl = installOrchestratorCacheWarm(pi, {
        enabled: () => true,
        ttlSec: () => 280,
        now: () => clock,
      });
      const emit = async (event: string, payload: any = {}) => {
        const results: any[] = [];
        for (const fn of handlers.get(event) ?? []) results.push(await fn(payload, ctx));
        return results;
      };

      await emit("context_with_system", {
        messages: [{ role: "system", content: "sys" }, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }],
      });
      await emit("agent_end", { messages: [] });

      // Builtin cache_warming_decision fires at T_decide = 10_000; HTTP takes 56s until T_done = 66_000 (rtt = 56_000 > 10_000).
      await emit("cache_warming_decision", { action: "warm" });
      const persistedTs = 66_000;
      entries.push({
        type: "usage",
        kind: "cache_warm",
        timestamp: new Date(persistedTs).toISOString(),
        usage: { cacheRead: 41_275, cacheWrite: 0, cost: { total: 0.001 } },
      });

      // Wake watchdog at T_decide + 252_000 (before 300s TTL!).
      const thisWarmStartAt = 10_000 + 252_000;
      clock = thisWarmStartAt;
      t.mock.timers.tick(252_000);
      await Promise.resolve();
      await Promise.resolve();
      assert.equal(calls.length, 1, "slow upstream (rtt=56s) must fire RTT-compensated warm immediately at T_decide + delayMs");
      assert.equal(
        ctrl.snapshot().nextWarmAt,
        thisWarmStartAt + 252_000,
        "subsequent compensated warm must anchor to thisWarmStartAt + delayMs",
      );

      // Builtin's stale decision arrives at T_done + 252_000 (56s after compensated warm) and must be suppressed.
      clock = persistedTs + 252_000;
      const staleDecisions = await emit("cache_warming_decision", { action: "warm" });
      assert.ok(staleDecisions.some((r) => r?.action === "stop"), "builtin's stale 308s decision must be suppressed");
      assert.equal(
        ctrl.snapshot().nextWarmAt,
        thisWarmStartAt + 252_000,
        "suppressing stale builtin decision must preserve compensated warm's schedule",
      );
      ctrl.dispose();
    } finally {
      t.mock.timers.reset();
    }
  }

  // 5) ctx.getSystemPrompt() reflecting post-before_agent_start forceSystemPrompt (e.g. disable-skills) overrides unstripped system messages.
  {
    const calls: Array<{ context: any }> = [];
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const m: any = { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } };
    const readTool = { name: "read", description: "Read", parameters: { type: "object" } };
    const pi: any = {
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand() {},
      getAllTools: () => [readTool],
      getActiveTools: () => ["read"],
    };
    const strippedPrompt = "Base prompt without available_skills";
    const ctx: any = {
      model: m,
      getSystemPrompt: () => strippedPrompt,
      sessionManager: { getSessionId: () => "sess-stripped-sys" },
      modelRegistry: {
        streamSimple(_m: any, context: any) {
          calls.push({ context });
          return { result: () => Promise.resolve({ stopReason: "stop", usage: { cacheRead: 41_275, cacheWrite: 0, cost: { total: 0 } } }) };
        },
      },
    };
    const ctrl = installOrchestratorCacheWarm(pi, {
      enabled: () => true,
      ttlSec: () => 280,
      fallbackDelayMs: 25,
      fallbackBufferMs: 5,
    });
    const emit = async (event: string, payload: any = {}) => {
      for (const fn of handlers.get(event) ?? []) await fn(payload, ctx);
    };

    // Simulate cache-warm's before_agent_start running BEFORE disable-skills sets forceSystemPrompt.
    await emit("before_agent_start", {
      type: "before_agent_start",
      systemPromptOptions: {},
    });
    await emit("context_with_system", {
      messages: [
        { role: "system", content: "Base prompt WITH <available_skills>...</available_skills>", toolsAdded: [readTool], timestamp: 0 },
        { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 },
      ],
    });
    await emit("agent_end", { messages: [] });
    await sleep(45);

    assert.equal(calls.length, 1);
    const sysMsg = calls[0]!.context.messages.find((msg: any) => msg.role === "system") ?? { content: calls[0]!.context.systemPrompt };
    assert.equal(sysMsg.content, strippedPrompt, "fallback must replay post-before_agent_start system prompt from ctx.getSystemPrompt()");
    ctrl.dispose();
  }
});

test("orchestrator coordinator keeps codemode in loadout and blocks write/bash both directly and nested", async (t) => {
  const agentDir = tempDir(t);
  installPrompts(agentDir);
  const harness = createExtensionHarness(((pi: any) => {
    for (const name of ["read", "grep", "find", "ls", "codemode", "edit", "write", "bash"]) {
      pi.registerTool({ name, description: name, parameters: {}, execute: async () => ({}) });
    }
    orchestratorProfile(pi, { agentDir });
  }) as never);

  await harness.emit("session_start", { reason: "startup" });
  const active = harness.pi.getActiveTools();
  for (const name of ["read", "grep", "find", "ls", "codemode", DELEGATE, MANAGE_EXECUTORS]) {
    assert.ok(active.includes(name), `expected ${name} in coordinator active tools: ${active.join(", ")}`);
  }
  for (const name of ["edit", "write", "bash"]) {
    assert.ok(!active.includes(name), `expected ${name} excluded from coordinator active tools`);
  }

  for (const name of ["read", "grep", "find", "ls", "codemode", DELEGATE, MANAGE_EXECUTORS]) {
    const direct = await harness.emit("tool_call", { toolName: name });
    assert.ok(direct.every((r) => r === undefined), `expected ${name} direct call to be allowed`);
    if (name !== "codemode") {
      const nested = await harness.emit("tool_call", { toolName: name, parentToolCallId: "cm-1" });
      assert.ok(nested.every((r) => r === undefined), `expected ${name} nested codemode call to be allowed`);
    }
  }

  for (const name of ["edit", "write", "bash", "unknown_tool"]) {
    const direct = await harness.emit("tool_call", { toolName: name });
    assert.ok(direct.some((r: any) => r?.block === true), `expected ${name} direct call to be blocked`);
    const nested = await harness.emit("tool_call", { toolName: name, parentToolCallId: "cm-1" });
    assert.ok(nested.some((r: any) => r?.block === true), `expected ${name} nested codemode call to be blocked`);
  }
});

test("cacheWarmExtension /reload disposes previous controller timer without session_shutdown and shares one controller across wrapped pi.events", async (t) => {
  const { EventEmitter } = await import("node:events");
  const { default: cacheWarmExtension } = await import("../extensions/cache-warm/index.ts");
  const { setSharedCacheWarmController } = await import("../profiles/core/cache-warm.ts");
  setSharedCacheWarmController(undefined);
  t.after(() => setSharedCacheWarmController(undefined));

  const agentDir = tempDir(t);
  installPrompts(agentDir);
  writeFileSync(
    join(agentDir, "profiles", "config.json"),
    JSON.stringify({
      orchestrator: { coordinator: { cacheWarm: true, cacheWarmTtlSec: 280, cacheWarmMaxActiveSec: 5_400 } },
    }),
  );

  // Simulate Pi's loader.js: each extension gets a freshly allocated { emit, on } wrapper over the shared EventEmitter.
  const makeWrappedBus = (emitter: InstanceType<typeof EventEmitter>) => ({
    emit: (channel: string, data: unknown) => emitter.emit(channel, data),
    on: (channel: string, handler: (data: unknown) => void) => {
      emitter.on(channel, handler);
      return () => emitter.off(channel, handler);
    },
  });

  const makeMockPi = (emitter: InstanceType<typeof EventEmitter>) => {
    const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
    const commands = new Map<string, any>();
    const pi: any = {
      events: makeWrappedBus(emitter),
      on(event: string, fn: any) {
        const list = handlers.get(event) ?? [];
        list.push(fn);
        handlers.set(event, list);
      },
      registerCommand(name: string, cmd: any) {
        commands.set(name, cmd);
      },
      registerTool() {},
      registerMessageRenderer() {},
      getAllTools: () => [],
      getActiveTools: () => [],
    };
    return { pi, handlers, commands };
  };

  t.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const bus1 = new EventEmitter();
    const first = makeMockPi(bus1);
    const orch1 = makeMockPi(bus1);
    const ctrl1 = cacheWarmExtension(first.pi, { agentDir });
    orchestratorProfile(orch1.pi, { agentDir });
    assert.equal(orch1.commands.has("warm"), false, "orchestrator must reuse cache-warm controller across distinct pi.events wrappers on same bus");

    const oldCalls: number[] = [];
    const oldCtx: any = {
      model: { ...(model("opus") as Record<string, unknown>), promptCache: { short: 280 } },
      sessionManager: { getSessionId: () => "sess-reload-1" },
      modelRegistry: {
        streamSimple() {
          oldCalls.push(1);
          return { result: () => Promise.resolve({ stopReason: "stop", usage: { cacheRead: 100, cacheWrite: 0, cost: { total: 0 } } }) };
        },
      },
    };
    for (const fn of first.handlers.get("context_with_system") ?? []) {
      await fn({ messages: [{ role: "system", content: "sys" }, { role: "user", content: [{ type: "text", text: "hi" }], timestamp: 1 }] }, oldCtx);
    }
    for (const fn of first.handlers.get("agent_end") ?? []) {
      await fn({ messages: [] }, oldCtx);
    }
    assert.ok(ctrl1.snapshot().nextWarmAt !== undefined, "old controller must have an armed fallback timer before /reload");

    // Simulate /reload WITHOUT firing session_shutdown on the old controller, with a fresh ExtensionAPI & event bus.
    const bus2 = new EventEmitter();
    const reloaded = makeMockPi(bus2);
    const ctrl2 = cacheWarmExtension(reloaded.pi, { agentDir });
    assert.notEqual(ctrl2, ctrl1, "/reload must install a fresh controller");
    assert.equal(ctrl1.snapshot().nextWarmAt, undefined, "old controller's pending fallback timer must be cleared on /reload");

    // Advance past the old controller's scheduled warm time (~267.4s) and confirm it does NOT fire.
    t.mock.timers.tick(280_000);
    await Promise.resolve();
    assert.equal(oldCalls.length, 0, "disposed pre-/reload controller must NOT fire its fallback timer");
    ctrl2.dispose();
  } finally {
    t.mock.timers.reset();
  }
});
