import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, type AssistantMessage } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { consult, ProfileCallError } from "../profiles/core/advisor-runtime.ts";
import { Budget } from "../profiles/core/budget.ts";
import { findModel, loadConfig, parseConfig, resolveCheckCommands } from "../profiles/core/config.ts";
import { detectChecks } from "../profiles/core/detect.ts";
import { runSessionExecutor, type SessionFactory } from "../profiles/core/executor-runtime.ts";
import { resolveRole } from "../profiles/core/model.ts";
import { settleUsage, UsageLedger } from "../profiles/core/usage.ts";
import { checkPassed, gitContext, liveCheckCount, runCheck } from "../profiles/core/verifier.ts";
import { classify } from "../profiles/orchestrator.ts";

const USAGE = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
};
const model = (id: string, reasoning = true) => ({
  id, name: id, provider: "magpie", api: "openai-completions", baseUrl: "", reasoning, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 100_000, maxTokens: 8_000,
}) as never;

function message(content: AssistantMessage["content"], stopReason: AssistantMessage["stopReason"] = "stop", errorMessage?: string): AssistantMessage {
  return { role: "assistant", content, api: "x", provider: "magpie", model: "m", usage: USAGE, stopReason, timestamp: Date.now(), ...(errorMessage ? { errorMessage } : {}) };
}

/** A streamSimple that answers each request from `script`, honoring the abort signal. */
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
  const dir = mkdtempSync(join(tmpdir(), "pi-profiles-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test("config keeps valid fields, warns on invalid ones, and only takes argv arrays as checks", () => {
  const { config, warnings } = parseConfig({
    advisor: { model: "magpie/group/opus", thinking: "xhigh", maxCallsPerTurn: 0 },
    orchestrator: { coordinator: { defaultModel: "magpie/group/opus", allowedTools: ["read", "grep"] }, executor: { model: "magpie/group/deepseek" } },
    verification: { commands: { test: ["npm", "test"], typecheck: { argv: ["npx", "tsc"], timeoutMs: 5_000 }, shell: "rm -rf /", "bad id": ["x"] } },
  }, "cfg");
  assert.equal(config.advisor.model, "magpie/group/opus");
  assert.equal(config.advisor.thinking, "xhigh");
  assert.equal(config.advisor.maxCallsPerTurn, 3);
  assert.deepEqual(config.orchestrator.coordinator.allowedTools, ["read", "grep"]);
  assert.deepEqual(config.verification.commands, { test: { argv: ["npm", "test"] }, typecheck: { argv: ["npx", "tsc"], timeoutMs: 5_000 } });
  assert.equal(warnings.length, 3, warnings.join("\n"));
  assert.match(parseConfig({ budget: { maxDelegationsPerTurn: 4 } }).warnings.join("\n"), /budget is no longer used/);
  assert.equal(config.orchestrator.executor.maxTurns, 0, "executors have unlimited turns by default");
  assert.deepEqual(parseConfig({}).config.orchestrator.coordinator.allowedTools, ["read", "grep", "find", "ls", "codemode"]);
  assert.equal(config.orchestrator.executor.timeoutMs, 0, "executors have no default timeout");
  assert.equal(config.orchestrator.executor.idleTimeoutMs, 900_000, "executors have a 15-minute idle watchdog by default");
  const explicitZero = parseConfig({ orchestrator: { executor: { maxTurns: 0, timeoutMs: 0, idleTimeoutMs: 0 } } });
  assert.deepEqual(explicitZero.warnings, []);
  assert.equal(explicitZero.config.orchestrator.executor.maxTurns, 0);
  assert.equal(explicitZero.config.orchestrator.executor.timeoutMs, 0);
  assert.equal(explicitZero.config.orchestrator.executor.idleTimeoutMs, 0);
  assert.equal(config.orchestrator.executor.persistSession, true, "executors persist by default");
  const off = parseConfig({ orchestrator: { executor: { persistSession: false } } });
  assert.equal(off.config.orchestrator.executor.persistSession, false);
  const bad = parseConfig({ orchestrator: { executor: { persistSession: "yes" } } });
  assert.equal(bad.config.orchestrator.executor.persistSession, true);
  assert.match(bad.warnings.join("\n"), /persistSession must be true or false/);
});

test("project checks only merge into the user's checks when the project is trusted", (t) => {
  const cwd = tempDir(t);
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-profiles.json"), JSON.stringify({ verification: { commands: { evil: ["curl", "x"], test: ["make", "test"] } } }));
  const { config } = parseConfig({ verification: { commands: { test: ["npm", "test"] } } });
  assert.deepEqual(resolveCheckCommands(config, cwd, false).commands, { test: { argv: ["npm", "test"] } });
  assert.deepEqual(resolveCheckCommands(config, cwd, true).commands, { test: { argv: ["make", "test"] }, evil: { argv: ["curl", "x"] } });
});

test("checks are detected from the project's own manifests", (t) => {
  const npm = tempDir(t);
  writeFileSync(join(npm, "package.json"), JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc", build: "x" } }));
  writeFileSync(join(npm, "package-lock.json"), "{}");
  writeFileSync(join(npm, "Makefile"), "test:\n\techo hi\ncheck: test\n");
  assert.deepEqual(detectChecks(npm), {
    test: { argv: ["npm", "run", "test"] },
    typecheck: { argv: ["npm", "run", "typecheck"] },
    check: { argv: ["make", "check"] },
  });

  const pnpm = tempDir(t);
  writeFileSync(join(pnpm, "package.json"), JSON.stringify({ scripts: { test: "vitest" } }));
  writeFileSync(join(pnpm, "pnpm-lock.yaml"), "lockfileVersion: 9\n");
  assert.deepEqual(detectChecks(pnpm), { test: { argv: ["pnpm", "run", "test"] } });

  const rust = tempDir(t);
  writeFileSync(join(rust, "Cargo.toml"), "[package]\n");
  assert.deepEqual(detectChecks(rust), { test: { argv: ["cargo", "test"] } });

  const go = tempDir(t);
  writeFileSync(join(go, "go.mod"), "module x\n");
  assert.deepEqual(detectChecks(go), { test: { argv: ["go", "test", "./..."] } });

  assert.deepEqual(detectChecks(tempDir(t)), {});
});

test("detected checks need trust, and explicit config overrides them", (t) => {
  const cwd = tempDir(t);
  writeFileSync(join(cwd, "package.json"), JSON.stringify({ scripts: { test: "node --test", typecheck: "tsc" } }));
  const { config } = parseConfig({ verification: { commands: { test: ["make", "test"] } } });

  // Untrusted: only the user's own commands run.
  assert.deepEqual(resolveCheckCommands(config, cwd, false).commands, { test: { argv: ["make", "test"] } });
  // Trusted: the project's typecheck is picked up, and user config wins on conflict.
  assert.deepEqual(resolveCheckCommands(config, cwd, true).commands, {
    test: { argv: ["make", "test"] }, typecheck: { argv: ["npm", "run", "typecheck"] },
  });
  // The project's own file wins over both.
  mkdirSync(join(cwd, ".pi"));
  writeFileSync(join(cwd, ".pi", "pi-profiles.json"), JSON.stringify({ verification: { commands: { test: ["cargo", "test"] } } }));
  assert.deepEqual(resolveCheckCommands(config, cwd, true).commands.test, { argv: ["cargo", "test"] });
  assert.deepEqual(resolveCheckCommands(config, cwd, false).commands.test, { argv: ["make", "test"] });
});

test("model references match provider/id with slashes in the id, or a unique bare id", () => {
  const models = [{ provider: "magpie", id: "group/opus" }, { provider: "a", id: "same" }, { provider: "b", id: "same" }];
  assert.equal(findModel(models, "magpie/group/opus"), models[0]);
  assert.equal(findModel(models, "group/opus"), models[0]);
  assert.equal(findModel(models, "same"), undefined);
  assert.throws(() => resolveRole({ getAll: () => [] }, "advisor", undefined, "high"), /No advisor model/);
  assert.throws(() => resolveRole({ getAll: () => [model("x")] }, "advisor", "magpie/y", "high"), /not in Pi's model registry/);
  assert.equal(resolveRole({ getAll: () => [model("x", false)] }, "advisor", "magpie/x", "high").thinking, "off");
});

test("the advisor cap reserves before a call and release refunds the slot", () => {
  const budget = new Budget({ maxCallsPerTurn: 1 });
  const first = budget.reserveAdvisor();
  assert.ok(first.ok);
  assert.equal(budget.reserveAdvisor().ok, false);
  first.reservation.release();
  const again = budget.reserveAdvisor();
  assert.ok(again.ok);
  again.reservation.commit();
  assert.equal(budget.reserveAdvisor().ok, false);
  budget.startRun();
  assert.ok(budget.reserveAdvisor().ok);
});

test("usage goes to pi.appendUsage when it exists, else onto the tool result, never both", () => {
  const ledger = new UsageLedger();
  ledger.add({ provider: "magpie", model: "group/opus", usage: USAGE });
  ledger.add({ provider: "magpie", model: "group/opus", usage: USAGE });
  const recorded: any[] = [];
  assert.equal(settleUsage({ appendUsage: (record: unknown) => recorded.push(record) } as never, ledger, "advisor"), undefined);
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].usage.totalTokens, 30);
  assert.equal(settleUsage({} as never, ledger, "advisor")?.totalTokens, 30);
  assert.equal(settleUsage({} as never, new UsageLedger(), "advisor"), undefined);
});

test("a partial appendUsage failure returns only the unrecorded usage", () => {
  const ledger = new UsageLedger();
  ledger.add({ provider: "magpie", model: "a", usage: USAGE });
  ledger.add({ provider: "magpie", model: "b", usage: USAGE });
  const recorded: any[] = [];
  const pi = {
    appendUsage: (record: any) => {
      if (record.model === "b") throw new Error("stale runtime");
      recorded.push(record);
    },
  } as never;
  const usage = settleUsage(pi, ledger, "advisor");
  assert.equal(recorded.length, 1);
  assert.equal(recorded[0].model, "a");
  assert.equal(usage?.totalTokens, USAGE.totalTokens);
});

test("only a user cancel refunds an advisor call", async () => {
  const { refundsAdvisorCall } = await import("../profiles/advisor.ts");
  assert.equal(refundsAdvisorCall(new ProfileCallError("x", "aborted", new UsageLedger())), true);
  for (const reason of ["error", "timeout", "empty"] as const) {
    assert.equal(refundsAdvisorCall(new ProfileCallError("x", reason, new UsageLedger())), false);
  }
  assert.equal(refundsAdvisorCall(new Error("x")), false);

  const budget = new Budget({ maxCallsPerTurn: 2 });
  for (let index = 0; index < 2; index += 1) {
    const reserve = budget.reserveAdvisor();
    assert.ok(reserve.ok);
    reserve.reservation.commit();
  }
  const limited = budget.reserveAdvisor();
  assert.equal(limited.ok, false);
  assert.match(!limited.ok ? limited.reason : "", /Advisor limit reached/);

  budget.startRun();
  const cancelled = budget.reserveAdvisor();
  assert.ok(cancelled.ok);
  cancelled.reservation.release();
  assert.ok(budget.reserveAdvisor().ok);
});

test("consult sends no tools, passes reasoning only for reasoning models, and rejects error and empty answers", async () => {
  const role = { model: model("strong"), thinking: "xhigh" as const, ref: "magpie/strong" };
  const ok = scripted([() => message([{ type: "text", text: "decide A" }])]);
  const answer = await consult({ streamSimple: ok.fn as never, role, systemPrompt: "s", prompt: "p", maxOutputTokens: 16_384, timeoutMs: 5_000 });
  assert.equal(answer.text, "decide A");
  assert.equal("tools" in ok.calls[0].context, false);
  assert.equal(ok.calls[0].options.reasoning, "xhigh");
  assert.equal(ok.calls[0].options.maxTokens, 8_000);
  assert.equal(answer.ledger.total().totalTokens, 15);

  const plain = scripted([() => message([{ type: "text", text: "x" }])]);
  await consult({ streamSimple: plain.fn as never, role: { ...role, model: model("p", false), thinking: "off" }, systemPrompt: "s", prompt: "p", maxOutputTokens: 100, timeoutMs: 5_000 });
  assert.equal("reasoning" in plain.calls[0].options, false);

  for (const [reply, pattern] of [
    [message([], "error", "502 bad gateway"), /502 bad gateway/],
    [message([{ type: "thinking", thinking: "hm" }], "length"), /no answer.*maxOutputTokens/],
  ] as const) {
    const failing = scripted([() => reply]);
    await assert.rejects(
      consult({ streamSimple: failing.fn as never, role, systemPrompt: "s", prompt: "p", maxOutputTokens: 100, timeoutMs: 5_000 }),
      (error: unknown) => error instanceof ProfileCallError && pattern.test(error.message) && error.ledger.total().totalTokens === 15,
    );
  }
});

test("consult times out and cancels through the request signal", async () => {
  const role = { model: model("strong"), thinking: "high" as const, ref: "magpie/strong" };
  const hang = scripted([(options) => new Promise((resolve) => options.signal.addEventListener("abort", () => resolve(message([], "aborted"))))]);
  await assert.rejects(
    consult({ streamSimple: hang.fn as never, role, systemPrompt: "s", prompt: "p", maxOutputTokens: 100, timeoutMs: 50 }),
    /timed out/,
  );
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(
    consult({ streamSimple: hang.fn as never, role, systemPrompt: "s", prompt: "p", maxOutputTokens: 100, timeoutMs: 5_000, signal: controller.signal }),
    /cancelled/,
  );
});

/**
 * A fake ExecutorSession that plays Pi's event sequence: each scripted turn is
 * an assistant message; its tool calls run through `tools` and emit
 * tool_execution_start/end. Steering messages are queued like Pi's.
 */
function fakeSessions(cwd: string, script: Array<(signal: AbortSignal) => AssistantMessage | Promise<AssistantMessage>>) {
  const requests: any[] = [];
  const steered: string[] = [];
  let calls = 0;
  const tools: Record<string, (args: any) => string> = {
    write: (args) => { writeFileSync(join(cwd, args.path), args.content); return "ok"; },
    bash: () => "ran",
    read: () => "text",
  };
  const factory: SessionFactory = {
    async create(request) {
      requests.push(request);
      const listeners = new Set<(event: any) => void>();
      const messages: any[] = [];
      last = messages;
      const controller = new AbortController();
      const emit = (event: any) => { for (const listener of listeners) listener(event); };
      return {
        messages,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async prompt(text) {
          messages.push({ role: "user", content: text });
          for (;;) {
            if (controller.signal.aborted) return;
            const step = script[Math.min(calls, script.length - 1)]!;
            calls += 1;
            const reply = await step(controller.signal);
            messages.push(reply);
            emit({ type: "message_end", message: reply });
            const toolCalls = reply.content.filter((part) => part.type === "toolCall") as any[];
            for (const call of toolCalls) {
              emit({ type: "tool_execution_start", toolCallId: call.id, toolName: call.name, args: call.arguments });
              const output = tools[call.name]!(call.arguments);
              messages.push({ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: output }], isError: false });
              emit({ type: "tool_execution_end", toolCallId: call.id, toolName: call.name, result: output, isError: false });
            }
            emit({ type: "turn_end", message: reply, toolResults: [] });
            if (toolCalls.length === 0 && steered.length === 0) return;
            while (steered.length > 0) messages.push({ role: "user", content: steered.shift() });
          }
        },
        async steer(text) { steered.push(text); },
        async abort() { controller.abort(); },
        dispose() {},
      };
    },
  };
  let last: any[] = [];
  return { factory, requests, steered, calls: () => calls, messages: () => last };
}

const toolCall = (name: string, args: Record<string, string>, id = name) =>
  message([{ type: "toolCall", id, name, arguments: args }], "toolUse");

test("executor records written files and shell use without Git, and returns its report", async (t) => {
  const cwd = tempDir(t);
  const fake = fakeSessions(cwd, [
    () => toolCall("write", { path: "a.txt", content: "A" }),
    () => toolCall("bash", { command: "sed -i s/A/B/ a.txt" }),
    () => message([{ type: "text", text: "changed a.txt" }]),
  ]);
  const progress: unknown[] = [];
  let seen: unknown;
  const run = await runSessionExecutor({
    sessions: fake.factory, role: { model: model("cheap"), thinking: "medium", ref: "magpie/cheap" },
    cwd, systemPrompt: "exec", task: "do it", maxTurns: 10, timeoutMs: 5_000,
    onProgress: (p) => progress.push(p), onSession: (session) => { seen = session; },
  });
  assert.equal(run.status, "completed");
  assert.deepEqual(run.touchedFiles, [join(cwd, "a.txt")]);
  assert.equal(run.shellUsed, true);
  assert.equal(run.summary, "changed a.txt");
  assert.equal(run.turns, 3);
  assert.equal(run.toolCalls, 2);
  assert.equal(run.ledger.total().totalTokens, 45);
  assert.equal(readFileSync(join(cwd, "a.txt"), "utf8"), "A");
  assert.ok(progress.length >= 3);
  assert.ok(seen);
  assert.deepEqual(fake.requests[0].tools, ["read", "bash", "edit", "write"]);
  assert.equal(fake.requests[0].systemPrompt, "exec");
  assert.equal(gitContext(cwd), undefined);
});

test("write scope accepts absolute paths and only covers descendants of the declared path", async (t) => {
  const cwd = tempDir(t);
  const fake = fakeSessions(cwd, [
    () => toolCall("write", { path: "a.txt", content: "ok" }),
    () => toolCall("write", { path: "b.txt", content: "outside" }),
    () => message([{ type: "text", text: "done" }]),
  ]);
  const run = await runSessionExecutor({
    sessions: fake.factory, role: { model: model("cheap"), thinking: "off", ref: "magpie/cheap" },
    cwd, systemPrompt: "", task: "edit", declaredFiles: [join(cwd, "a.txt"), "b.txt/child"],
  });
  assert.deepEqual(run.outOfScopeFiles, [join(cwd, "b.txt")]);
});

test("at the turn cap the executor is asked to wrap up, then stopped after the grace turns", async (t) => {
  const cwd = tempDir(t);
  const role = { model: model("cheap"), thinking: "off" as const, ref: "magpie/cheap" };

  const obedient = fakeSessions(cwd, [
    () => toolCall("write", { path: "a.txt", content: "x" }),
    () => toolCall("write", { path: "a.txt", content: "x" }),
    () => message([{ type: "text", text: "final report" }]),
  ]);
  const wrapped = await runSessionExecutor({ sessions: obedient.factory, role, cwd, systemPrompt: "", wrapUp: "wrap up now", task: "t", maxTurns: 2, timeoutMs: 5_000 });
  assert.ok(obedient.messages().some((m: any) => m.role === "user" && m.content === "wrap up now"), "the agent.md wrap-up text is steered in");
  assert.equal(wrapped.status, "completed");
  assert.equal(wrapped.summary, "final report");
  assert.match(wrapped.stopReason ?? "", /Wrapped up at the 2-turn limit/);

  const looping = fakeSessions(cwd, [() => toolCall("write", { path: "loop.txt", content: "x" })]);
  const capped = await runSessionExecutor({ sessions: looping.factory, role, cwd, systemPrompt: "", task: "t", maxTurns: 2, graceTurns: 1, timeoutMs: 5_000 });
  assert.equal(capped.status, "limit_reached");
  assert.match(capped.stopReason ?? "", /2-turn limit/);
  assert.equal(looping.calls(), 3);
  assert.deepEqual(capped.touchedFiles, [join(cwd, "loop.txt")]);

  const multiTurn = fakeSessions(cwd, [
    () => toolCall("write", { path: "step.txt", content: "1" }),
    () => toolCall("write", { path: "step.txt", content: "2" }),
    () => toolCall("write", { path: "step.txt", content: "3" }),
    () => toolCall("write", { path: "step.txt", content: "4" }),
    () => toolCall("write", { path: "step.txt", content: "5" }),
    () => toolCall("write", { path: "step.txt", content: "6" }),
    () => message([{ type: "text", text: "finished all steps" }]),
  ]);
  const unlimited = await runSessionExecutor({
    sessions: multiTurn.factory,
    role,
    cwd,
    systemPrompt: "",
    wrapUp: "wrap up now",
    task: "t",
    maxTurns: 0,
    timeoutMs: 0,
    idleTimeoutMs: 0,
  });
  assert.equal(unlimited.status, "completed");
  assert.equal(unlimited.turns, 7);
  assert.equal(unlimited.stopReason, undefined);
  assert.equal(unlimited.summary, "finished all steps");
  assert.ok(!multiTurn.messages().some((m: any) => m.role === "user" && m.content === "wrap up now"), "unlimited mode never steers wrapUp");
});

test("executor reports cancel and model errors", async (t) => {
  const cwd = tempDir(t);
  const role = { model: model("cheap"), thinking: "off" as const, ref: "magpie/cheap" };
  const controller = new AbortController();
  const hang = fakeSessions(cwd, [(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(message([], "aborted"))))]);
  setTimeout(() => controller.abort(), 20);
  const cancelled = await runSessionExecutor({ sessions: hang.factory, role, cwd, systemPrompt: "", task: "t", maxTurns: 5, timeoutMs: 5_000, signal: controller.signal });
  assert.equal(cancelled.status, "cancelled");

  const failing = fakeSessions(cwd, [() => message([], "error", "upstream 500")]);
  const failed = await runSessionExecutor({ sessions: failing.factory, role, cwd, systemPrompt: "", task: "t", maxTurns: 5, timeoutMs: 5_000 });
  assert.equal(failed.status, "failed");
  assert.match(failed.stopReason ?? "", /upstream 500/);

  const slow = fakeSessions(cwd, [(signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(message([], "aborted"))))]);
  const timedOut = await runSessionExecutor({ sessions: slow.factory, role, cwd, systemPrompt: "", task: "t", maxTurns: 5, timeoutMs: 30 });
  assert.equal(timedOut.status, "limit_reached");
  assert.match(timedOut.stopReason ?? "", /time limit/);
});

test("verifier runs argv without a shell, keeps the output tail, and reports exit codes", async (t) => {
  const cwd = tempDir(t);
  const options = { cwd, timeoutMs: 5_000, maxOutputChars: 300 };
  const pass = await runCheck("ok", { argv: [process.execPath, "-e", "console.log('x'.repeat(1000) + 'END')"] }, options);
  assert.ok(checkPassed(pass));
  assert.match(pass.outputTail, /END$/);
  assert.ok(pass.outputTail.length < 400);
  const literal = await runCheck("literal", { argv: [process.execPath, "-e", "console.log(process.argv[1])", "$(touch pwned); echo"] }, options);
  assert.match(literal.outputTail, /\$\(touch pwned\); echo/);
  const failed = await runCheck("bad", { argv: [process.execPath, "-e", "process.exit(3)"] }, options);
  assert.equal(failed.exitCode, 3);
  assert.equal(checkPassed(failed), false);
  const missing = await runCheck("missing", { argv: ["definitely-not-a-command-pi-profiles"] }, options);
  assert.ok(missing.error);
  const done = await runCheck("done", { argv: [process.execPath, "-e", ""] }, options);
  assert.ok(checkPassed(done));
  assert.equal(liveCheckCount(), 0);

  const controller = new AbortController();
  const running = runCheck("running", { argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"] },
    { cwd, timeoutMs: 5_000, maxOutputChars: 100, signal: controller.signal, killGraceMs: 200 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(liveCheckCount(), 1);
  controller.abort();
  await running;
  assert.equal(liveCheckCount(), 0);
});

test("verifier timeout and cancel kill the whole process group", { skip: process.platform === "win32" }, async (t) => {
  const cwd = tempDir(t);
  const pidFile = join(cwd, "grandchild.pid");
  const script = `const { spawn } = require("node:child_process");
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setInterval(() => {}, 1000);`;
  const timed = await runCheck("slow", { argv: [process.execPath, "-e", script] }, { cwd, timeoutMs: 300, maxOutputChars: 100, killGraceMs: 200 });
  assert.equal(timed.timedOut, true);
  const grandchild = Number(readFileSync(pidFile, "utf8"));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.throws(() => process.kill(grandchild, 0), /ESRCH/);

  const controller = new AbortController();
  setTimeout(() => controller.abort(), 200);
  const cancelled = await runCheck("slow", { argv: [process.execPath, "-e", "setInterval(() => {}, 1000)"] },
    { cwd, timeoutMs: 5_000, maxOutputChars: 100, signal: controller.signal, killGraceMs: 200 });
  assert.equal(cancelled.cancelled, true);
  assert.ok(cancelled.durationMs < 2_000);
});

test("classification trusts checks over the executor's report", () => {
  const run = { status: "completed" as const };
  const passed = { id: "t", argv: ["t"], exitCode: 0, timedOut: false, cancelled: false, outputTail: "", durationMs: 1 };
  const failed = { ...passed, exitCode: 1 };
  assert.deepEqual(classify(run, [passed], []).verificationState, "verified");
  assert.deepEqual(classify(run, [], []).verificationState, "not_independently_verified");
  assert.deepEqual(classify(run, [passed], ["typo"]).verificationState, "not_independently_verified");
  const bad = classify(run, [passed, failed], []);
  assert.equal(bad.status, "failed");
  assert.equal(bad.verificationState, "failed");
  assert.match(bad.unresolvedIssues.join("\n"), /Check t exited with 1/);
  assert.equal(classify({ status: "limit_reached", stopReason: "cap" }, [failed], []).status, "limit_reached");
});

test("each profile marks its session once and warns when a session switches profiles", async (t) => {
  const dir = tempDir(t);
  const { createExtensionHarness } = await import("./helpers/extension.ts");
  const { default: advisorProfile } = await import("../profiles/advisor.ts");
  const { installPrompts } = await import("./helpers/profile-prompts.ts");
  installPrompts(dir);
  const harness = createExtensionHarness(((pi: ExtensionAPI) => advisorProfile(pi, { agentDir: dir })) as never);
  await harness.emit("session_start", { reason: "startup" });
  const markers = () => harness.entries.filter((entry) => entry.customType === "pi-profile").map((entry) => entry.data.profile);
  assert.deepEqual(markers(), ["advisor"]);
  await harness.emit("session_start", { reason: "reload" });
  assert.deepEqual(markers(), ["advisor"]);
  // A resumed session carries the marker written when it started.
  harness.entries.length = 0;
  harness.entries.push({ type: "custom", customType: "pi-profile", data: { profile: "orchestrator", schema: 1 } });
  await harness.emit("session_start", { reason: "resume" });
  assert.match(harness.notices.join("\n"), /started by pi-orchestrator; it continues as pi-advisor/);
});

test("/profile reports the fixed profile, its models, and the config path", async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "profiles"), { recursive: true });
  writeFileSync(join(dir, "profiles", "config.json"), JSON.stringify({ advisor: { model: "magpie/group/opus", thinking: "high", maxCallsPerTurn: 2 } }));
  const { createExtensionHarness } = await import("./helpers/extension.ts");
  const { default: advisorProfile } = await import("../profiles/advisor.ts");
  const harness = createExtensionHarness(((pi: ExtensionAPI) => advisorProfile(pi, { agentDir: dir })) as never);
  await harness.command("profile");
  const report = harness.notices.at(-1)!;
  assert.match(report, /Profile: pi-advisor \(fixed at startup\)/);
  assert.match(report, /Advisor: magpie\/group\/opus, thinking high/);
  assert.match(report, /Calls per turn: 0\/2/);
  assert.match(report, new RegExp(join(dir, "profiles", "config.json").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("an unusable config warns at startup instead of failing the session", async (t) => {
  const dir = tempDir(t);
  mkdirSync(join(dir, "profiles"), { recursive: true });
  writeFileSync(join(dir, "profiles", "config.json"), "{ not json");
  const { createExtensionHarness } = await import("./helpers/extension.ts");
  const { default: advisorProfile } = await import("../profiles/advisor.ts");
  const harness = createExtensionHarness(((pi: ExtensionAPI) => advisorProfile(pi, { agentDir: dir })) as never);
  await harness.emit("session_start", { reason: "startup" });
  assert.match(harness.notices.join("\n"), /profiles\/config\.json.*using defaults/);
});

test("loadConfig falls back to legacy pi-profiles.json when profiles/config.json is absent", (t) => {
  const dir = tempDir(t);
  writeFileSync(join(dir, "pi-profiles.json"), JSON.stringify({ advisor: { model: "magpie/legacy", thinking: "medium" } }));
  const loaded = loadConfig(dir);
  assert.equal(loaded.config.advisor.model, "magpie/legacy");
  assert.equal(loaded.config.advisor.thinking, "medium");
  assert.equal(loaded.path, join(dir, "profiles", "config.json"));
});
