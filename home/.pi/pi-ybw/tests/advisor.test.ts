import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const AGENT_DIR = mkdtempSync(join(tmpdir(), "pi-advisor-test-"));
process.env.PI_CODING_AGENT_DIR = AGENT_DIR;
delete process.env.PI_ADVISOR_ROLE;
for (const key of ["TERM_PROGRAM", "REX_SESSION", "REX_BLOCK", "HERDR_BIN_PATH"]) delete process.env[key];
process.env.HERDR_PANE_ID = "w1:p1";

const advisor = await import("../extensions/advisor/index.ts");
const bridge = await import("../extensions/advisor/bridge.ts");
const mux = await import("../extensions/advisor/mux.ts");

const CONFIG = join(AGENT_DIR, "advisor.json");
const REASONING = { provider: "p", id: "big", reasoning: true, thinkingLevelMap: { xhigh: "xhigh", minimal: null } };

function user(text: string, id = text) {
  return { type: "message", id, message: { role: "user", content: [{ type: "text", text }] } };
}
function assistant(text: string, extra: Record<string, unknown> = {}) {
  return {
    type: "message", id: `a-${text}`,
    message: {
      role: "assistant", content: [{ type: "text", text }], provider: "p", model: "big", stopReason: "stop",
      usage: { input: 10, output: 5, cacheRead: 1, cacheWrite: 0, cost: { total: 0.01 } }, ...extra,
    },
  };
}

test("config persists settings but never the mode", () => {
  const saved = {
    provider: "p", modelId: "big", thinking: "xhigh", splitRatio: 0.5,
    maxCalls: 3, timeoutSeconds: 120, queueWaitSeconds: 5, contextChars: 8_000,
  };
  advisor.saveConfig({ ...saved, mode: "on" } as never, CONFIG);
  assert.deepEqual(JSON.parse(readFileSync(CONFIG, "utf8")), saved);
  assert.deepEqual(advisor.loadConfig(CONFIG), saved);

  // Out-of-range limits and unknown thinking fall back to defaults.
  writeFileSync(CONFIG, JSON.stringify({
    thinking: "bogus", splitRatio: 5, maxCalls: 0, timeoutSeconds: 10, queueWaitSeconds: 601, contextChars: "x",
  }));
  assert.deepEqual(advisor.loadConfig(CONFIG), {
    thinking: "high", splitRatio: 0.5, maxCalls: 8, timeoutSeconds: 1_800, queueWaitSeconds: 120, contextChars: 24_000,
  });

  // A legacy file without limits keeps the defaults.
  writeFileSync(CONFIG, JSON.stringify({ provider: "p", modelId: "big" }));
  assert.deepEqual(advisor.loadConfig(CONFIG), {
    provider: "p", modelId: "big", thinking: "high", splitRatio: 0.5,
    maxCalls: 8, timeoutSeconds: 1_800, queueWaitSeconds: 120, contextChars: 24_000,
  });

  // A valid JSON scalar is not a config object.
  writeFileSync(CONFIG, "null");
  assert.deepEqual(advisor.loadConfig(CONFIG), {
    thinking: "high", splitRatio: 0.5, maxCalls: 8, timeoutSeconds: 1_800, queueWaitSeconds: 120, contextChars: 24_000,
  });
});

test("a stale heartbeat is confirmed against the process start time", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-health-"));
  try {
    bridge.writeJsonAtomic(dir, "ready.json", { pid: process.pid, startedAt: Date.now() });
    writeFileSync(join(dir, "heartbeat"), "");
    assert.equal(advisor.paneHealthy(dir, process.pid), true);

    const old = new Date(Date.now() - 20_000);
    utimesSync(join(dir, "heartbeat"), old, old);
    assert.equal(
      advisor.paneHealthy(dir, process.pid, Date.now(), () => Date.now() - 3_600_000),
      false,
      "a reused pid is not the advisor",
    );
    assert.equal(
      advisor.paneHealthy(dir, process.pid, Date.now(), () => Date.now()),
      true,
      "the same process is still alive after a suspend",
    );

    writeFileSync(join(dir, "heartbeat"), "");
    assert.equal(advisor.paneHealthy(dir, process.pid + 1), false, "pid mismatch");

    rmSync(join(dir, "heartbeat"));
    assert.equal(advisor.paneHealthy(dir, process.pid), false, "missing heartbeat");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("pruning keeps a live executor bridge and removes dead owners", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-prune-"));
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => dead.on("exit", resolve));
  const live = join(root, `pi-advisor-${process.pid}-live`);
  const stale = join(root, `pi-advisor-${dead.pid}-stale`);
  const old = new Date(Date.now() - 120_000);
  try {
    for (const dir of [live, stale]) {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "launch.pid"), String(dead.pid));
      utimesSync(dir, old, old);
    }
    advisor.pruneStaleBridges(root);
    assert.equal(existsSync(live), true, "the live executor still owns its bridge");
    assert.equal(existsSync(stale), false, "the dead executor's bridge is removed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pruning never kills a reused launch pid", async () => {
  const root = mkdtempSync(join(tmpdir(), "pi-advisor-prune-"));
  const dead = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  await new Promise((resolve) => dead.on("exit", resolve));
  const orphan = spawn("sleep", ["60"], { stdio: "ignore" });
  const unrelated = spawn("sleep", ["60"], { stdio: "ignore" });
  const old = new Date(Date.now() - 120_000);
  const orphanDir = join(root, `pi-advisor-${dead.pid}-orphan`);
  const reusedDir = join(root, `pi-advisor-${dead.pid}-reused`);
  try {
    for (const [dir, pid, startedAt] of [
      [orphanDir, orphan.pid!, Date.now()],
      // This live pid is not the advisor that wrote the bridge: a reused pid.
      [reusedDir, unrelated.pid!, Date.now() - 3_600_000],
    ] as const) {
      mkdirSync(dir, { mode: 0o700 });
      writeFileSync(join(dir, "launch.pid"), String(pid));
      bridge.writeJsonAtomic(dir, "ready.json", { pid, startedAt });
      utimesSync(dir, old, old);
    }
    advisor.pruneStaleBridges(root);
    await waitFor(() => (bridge.isProcessAlive(orphan.pid!) ? undefined : true));
    assert.equal(bridge.isProcessAlive(orphan.pid!), false, "the verified orphan advisor is stopped");
    assert.equal(bridge.isProcessAlive(unrelated.pid!), true, "a reused pid is not killed");
    assert.equal(existsSync(reusedDir), true, "an unverifiable live launcher is left alone");
  } finally {
    orphan.kill("SIGTERM");
    unrelated.kill("SIGTERM");
    rmSync(root, { recursive: true, force: true });
  }
});

test("rex split passes the share and launch script as separate arguments", async () => {
  const calls: string[][] = [];
  const pi = {
    exec: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return { code: 0, stdout: JSON.stringify({ block_ids: ["b1"] }), stderr: "" };
    },
  };
  const pane = await mux.openPane(
    pi as never, { provider: "rex", command: "rex", sessionId: "s", blockId: "b0" }, "/w", 0.35, "/tmp/d/launch.sh",
  );
  assert.deepEqual(pane, { provider: "rex", id: "b1" });
  assert.deepEqual(calls[0], [
    "rex", "split", "-s", "s", "-b", "b0", "--split=right", "--ratio", "35", "-c", "/w",
    "--label", "Advisor", "--focus=false", "--json", "--", "/tmp/d/launch.sh",
  ]);
});

test("thinking levels follow the model's capabilities", () => {
  assert.deepEqual(advisor.supportedThinkingLevels(REASONING), ["off", "low", "medium", "high", "xhigh"]);
  assert.deepEqual(advisor.supportedThinkingLevels({ provider: "p", id: "x" }), ["off"]);
  assert.equal(advisor.clampThinking(REASONING, "max"), "xhigh");
  assert.equal(advisor.clampThinking(REASONING, "minimal"), "low");
  assert.equal(advisor.clampThinking({ provider: "p", id: "x" }, "high"), "off");
});

test("launch script inherits trust, gives the advisor no tools, and quotes every word", () => {
  const base = {
    bridgeDir: "/tmp/pi-advisor-1-ab", cwd: "/work/it's", promptFile: "/tmp/pi-advisor-1-ab/advisor-prompt.md",
    model: { provider: "p", modelId: "big", thinking: "high" } as const,
  };
  const script = advisor.buildLaunchScript({
    ...base, projectTrusted: true,
  });
  assert.match(script, /^#!\/bin\/sh\n/);
  assert.match(script, /cd '\/work\/it'\\''s' \|\| exit 1/);
  assert.match(script, /PI_ADVISOR_ROLE=advisor PI_ADVISOR_BRIDGE='\/tmp\/pi-advisor-1-ab'/);
  for (const flag of [
    "'--no-session'", "'--no-tools'",
    "'--approve'", "'-nc'", "'-ns'", "'-np'", "'-ne'", "'--thinking' 'high'",
    "'--system-prompt' '/tmp/pi-advisor-1-ab/advisor-prompt.md'",
  ]) {
    assert.ok(script.includes(flag), flag);
  }
  assert.doesNotMatch(script, /--append-system-prompt/);
  assert.doesNotMatch(script, /--no-approve/);
  assert.doesNotMatch(script, /'--tools'/, "the advisor gets no tools, not even read-only ones");
  assert.doesNotMatch(script, /--no-mcp|--exclude-tools/, "no unsupported or redundant flags");
  assert.match(script, /printf '%s' "\$\$" > "\$PI_ADVISOR_BRIDGE\/launch\.pid"/);
  assert.match(script, /\nexec '/);

  const untrusted = advisor.buildLaunchScript({ ...base, projectTrusted: false });
  assert.ok(untrusted.includes("'--no-approve'"));
  assert.doesNotMatch(untrusted, /--approve/);
  assert.ok(untrusted.includes("'--system-prompt'"), "the advisor role is pinned regardless of project trust");
});

test("mux host prefers the terminal named by TERM_PROGRAM", () => {
  const both = { HERDR_PANE_ID: "w1:p1", REX_SESSION: "s", REX_BLOCK: "b", REX_BIN_DIR: "/opt/rex/bin" };
  assert.deepEqual(mux.resolveMuxHost({ ...both, TERM_PROGRAM: "rex" }),
    { provider: "rex", command: "/opt/rex/bin/rex", sessionId: "s", blockId: "b" });
  assert.deepEqual(mux.resolveMuxHost(both), { provider: "herdr", command: "herdr", paneId: "w1:p1" });
  assert.ok("error" in mux.resolveMuxHost({}));
});

test("herdr split gives the advisor its share and runs the launch script", async () => {
  const calls: string[][] = [];
  const pi = {
    exec: async (command: string, args: string[]) => {
      calls.push([command, ...args]);
      return args[1] === "split"
        ? { code: 0, stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p2" } } }), stderr: "" }
        : { code: 0, stdout: "{}", stderr: "" };
    },
  };
  const pane = await mux.openPane(pi as never, { provider: "herdr", command: "herdr", paneId: "w1:p1" }, "/w", 0.4, "/tmp/d/launch.sh");
  assert.deepEqual(pane, { provider: "herdr", id: "w1:p2" });
  assert.deepEqual(calls[0], ["herdr", "pane", "split", "w1:p1", "--direction", "right", "--ratio", "0.60", "--cwd", "/w", "--no-focus"]);
  assert.deepEqual(calls[1], ["herdr", "pane", "run", "w1:p2", "exec '/tmp/d/launch.sh'"]);
});

test("outcome waits for a clean answer and reports steering", () => {
  const marker = `${bridge.requestMarker("r1")} · R1`;
  assert.equal(bridge.collectOutcome([user(marker), assistant("partial", { stopReason: "aborted" })], "r1"), undefined);
  assert.equal(bridge.collectOutcome([user("other")], "r1"), undefined);

  const outcome = bridge.collectOutcome([
    user(marker), assistant("partial", { stopReason: "aborted" }), user("focus on auth"), assistant("Use plan B."),
  ], "r1");
  assert.equal(outcome?.reply, "Use plan B.");
  assert.deepEqual(outcome?.steering, ["focus on auth"]);
  assert.equal(outcome?.model, "p/big");
  assert.equal(outcome?.usage.input, 20);

  const failed = bridge.collectOutcome([user(marker), assistant("", { stopReason: "error", errorMessage: "429" })], "r1");
  assert.equal(failed?.error, "429");

  // A finished turn with no text must not look like a human abort.
  const empty = bridge.collectOutcome([user(marker), assistant("", { stopReason: "stop" })], "r1");
  assert.match(empty?.error ?? "", /without an answer/);
  const cut = bridge.collectOutcome([user(marker), assistant("", { stopReason: "length" })], "r1");
  assert.match(cut?.error ?? "", /output limit/);
  const cutWithText = bridge.collectOutcome([user(marker), assistant("partial answer", { stopReason: "length" })], "r1");
  assert.match(cutWithText?.error ?? "", /output limit/, "partial text is not a complete answer");

  // A tool call is not a final answer even when the assistant wrote a preamble.
  const toolUse = bridge.collectOutcome([user(marker), assistant("let me check", { stopReason: "toolUse" })], "r1");
  assert.equal(toolUse, undefined);
});

test("review plans only read shell fences, not expected output", () => {
  const outputOnly = "The command prints:\n\n```text\n5\n```\n";
  assert.deepEqual(bridge.parseReviewPlan(outputOnly), { commands: [], verdict: undefined });
  const plan = bridge.parseReviewPlan('```sh\n$ python -c "print(2+3)"\n# comment\n```');
  assert.deepEqual(plan, { commands: ['python -c "print(2+3)"'], verdict: undefined });

  // A verdict token inside a command or prose must not skip the checks.
  assert.deepEqual(bridge.parseReviewPlan('```sh\ngrep -q "VERDICT: FAIL" out.txt\n```'), {
    commands: ['grep -q "VERDICT: FAIL" out.txt'], verdict: undefined,
  });
  assert.deepEqual(bridge.parseReviewPlan('I will reply VERDICT: PASS if the test passes.\n```sh\nnpm test\n```'), {
    commands: ['npm test'], verdict: undefined,
  });
  assert.deepEqual(bridge.parseReviewPlan("VERDICT: PASS"), { commands: [], verdict: "pass" });
  assert.equal(bridge.parseVerdict('```\nVERDICT: PASS\n```\nVERDICT: FAIL'), "fail");
  assert.equal(bridge.parseVerdict("**VERDICT: PASS**"), "pass");
  assert.equal(bridge.parseVerdict("I will reply VERDICT: PASS if it works."), undefined);

  // Models often bold only the label or use a heading.
  assert.equal(bridge.parseVerdict("**VERDICT:** PASS"), "pass");
  assert.equal(bridge.parseVerdict("## Verdict: FAIL\n\nsrc/a.ts:3 is wrong."), "fail");
  assert.equal(bridge.parseVerdict("__Verdict__: pass"), "pass");
  assert.equal(bridge.parseVerdict("**Decision:** I will reply VERDICT: PASS later."), undefined);

  // A continued line is one command, not two.
  assert.deepEqual(bridge.parseReviewPlan("```sh\nnode --test \\\n  tests/a.test.ts\nnpm run lint\n```").commands, [
    "node --test tests/a.test.ts", "npm run lint",
  ]);
});

test("request ids do not collide across round numbers", () => {
  const first = `${bridge.requestMarker("7-1")} · R1`;
  const tenth = `${bridge.requestMarker("7-10")} · R10`;
  const entries = [user(first), assistant("one"), user(tenth), assistant("ten")];
  assert.equal(bridge.requestIndex(entries, "7-1"), 0);
  assert.equal(bridge.requestIndex(entries, "7-10"), 2);
  assert.equal(bridge.collectOutcome([user(tenth), assistant("ten")], "7-1"), undefined);
  assert.equal(bridge.collectOutcome([user(first), assistant("one")], "7-10"), undefined);
});

test("transcript keeps the newest context and skips advisor tool traffic", () => {
  const entries = [
    user("old ".repeat(200), "u1"),
    { type: "message", message: { role: "assistant", content: [{ type: "toolCall", name: "ask_advisor", arguments: {} }, { type: "toolCall", name: "read", arguments: { path: "a.ts" } }] } },
    { type: "message", message: { role: "toolResult", toolName: "ask_advisor", content: [{ type: "text", text: "SECRET" }] } },
    user("newest question", "u2"),
  ];
  const text = bridge.renderTranscript(entries as never, 200, "ask_advisor");
  assert.match(text, /newest question/);
  assert.match(text, /earlier context omitted/);
  assert.doesNotMatch(text, /SECRET/);
  assert.match(bridge.renderTranscript(entries as never, 10_000, "ask_advisor"), /→ read \{"path":"a.ts"\}/);
});

test("the task stays pinned when a long run overflows the budget", () => {
  const entries = [user("THE REQUIREMENTS: keep it read-only", "spec")];
  for (let index = 0; index < 200; index += 1) {
    entries.push({ type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: `noise ${index} `.repeat(20) }] } } as never);
  }
  entries.push(user("THE QUESTION IS NOW", "last"));

  const text = bridge.renderTranscript(entries as never, 3_000, "ask_advisor");
  assert.match(text, /THE REQUIREMENTS/);
  assert.match(text, /THE QUESTION IS NOW/);
  assert.match(text, /earlier context omitted/);
  assert.ok(text.length < 3_600, `stayed near budget, got ${text.length}`);
  assert.doesNotMatch(text, /noise 0 /);
});

test("long tool output keeps its end, where errors and summaries are", () => {
  const output = `progress ${"x".repeat(5_000)} FINAL ERROR: boom`;
  const entries = [
    user("run the tests", "u1"),
    { type: "message", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: output }] } },
    { type: "message", message: { role: "bashExecution", command: "make", output: `start ${"y".repeat(5_000)} make: *** [all] Error 2`, exitCode: 2 } },
  ];
  const text = bridge.renderTranscript(entries as never, 10_000, "ask_advisor");
  assert.match(text, /progress/);
  assert.match(text, /FINAL ERROR: boom/);
  assert.match(text, /make: \*\*\* \[all\] Error 2/);
  assert.ok(text.length < 3_000, `output stays clipped, got ${text.length}`);
});

test("bash writes are detected with flags, and quoted words are not writes", () => {
  for (const command of [
    "mkdir -p build", "rm -f out.txt", "cp -r a b", "mv -f a b", "chmod +x run.sh", "ln -s a b",
    "printf x | tee -a log", "patch -p1 < fix.diff", "sed -i.bak 's/a/b/' f", "perl -pi -e 's/a/b/' f",
    "find . -name '*.pyc' -delete", "echo x > src/a.py", "git stash", "curl -fsSL -o tool.tgz https://example.test/t",
  ]) {
    assert.equal(advisor.writesWorkspace(command), true, command);
  }
  for (const command of [
    'grep -rn "mkdir" src', "node -e 'const f = (x) => x'", "ls missing 2>/dev/null", "npm test 2>&1",
    "git log --oneline -5", "sed -n 1,5p f", "git commit -m 'rm the old cp helper'",
  ]) {
    assert.equal(advisor.writesWorkspace(command), false, command);
  }
});

test("checks that delete, edit in place, or change history are unsafe", () => {
  for (const command of [
    "rm notes.txt", "git stash", "git checkout -- .", "git restore src/a.py", "sed -i 's/a/b/' f",
    "find . -name '*.tmp' -delete", "git push origin main", "git clean -fd", "sh -c 'rm -rf build'",
    "sudo make install", "mv a.py b.py",
  ]) {
    assert.equal(advisor.unsafeCheck(command), true, command);
  }
  for (const command of [
    "npm test", "python -m pytest -q", 'grep -n "TODO" src/a.py', "git diff --stat",
    "node --test tests/a.test.ts", "sed -n 1,20p src/a.py", "printenv HOME",
  ]) {
    assert.equal(advisor.unsafeCheck(command), false, command);
  }
});

test("the advisor prompt defers to the review request format", () => {
  const prompt = readFileSync(new URL("../extensions/advisor/advisor-prompt.md", import.meta.url), "utf8");
  assert.match(prompt, /· checks/);
  assert.match(prompt, /· verdict/);
});

test("a small context still keeps most of the task", () => {
  const entries = [user("THE TASK: keep this requirement. ".repeat(80), "spec")];
  const text = bridge.renderTranscript(entries as never, 2_000, "ask_advisor");
  assert.match(text, /THE TASK/);
  assert.ok(text.length > 1_500, `kept most of the task, got ${text.length}`);
  assert.ok(text.length <= 2_000, `stayed within the small budget, got ${text.length}`);
});

function executorHarness(options: { authOk?: boolean; confirmChecks?: boolean } = {}) {
  const tools = new Map<string, any>();
  const commands = new Map<string, any>();
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const execCalls: string[][] = [];
  let active = ["read", "bash", "ask_advisor"];
  const statuses: Array<string | undefined> = [];
  const footers: unknown[] = [];
  const notices: string[] = [];
  const sent: string[] = [];
  const nudges: Array<{ message: any; options: any }> = [];
  const branch: any[] = [user("fix the bug", "e1")];
  const say = (text: string, stopReason = "stop") => {
    branch.push({
      type: "message", id: `a${branch.length}`,
      message: {
        role: "assistant", content: [{ type: "text", text }], stopReason,
        provider: "p", model: "big", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
      },
    });
  };
  const execResult = (args: string[]) => {
    if (args[1] === "split") return { code: 0, stdout: JSON.stringify({ result: { pane: { pane_id: "w1:p9" } } }), stderr: "" };
    if (args[0] === "status") return { code: 0, stdout: " M src/calc.py\n", stderr: "" };
    if (args[0] === "diff") return { code: 0, stdout: "diff --git a/src/calc.py b/src/calc.py\n-    return a - b\n+    return a + b\n", stderr: "" };
    return { code: 0, stdout: "{}", stderr: "" };
  };
  const pi = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    registerTool: (tool: any) => tools.set(tool.name, tool),
    registerCommand: (name: string, command: any) => commands.set(name, command),
    registerShortcut() {},
    getActiveTools: () => [...active],
    setActiveTools: (next: string[]) => { active = [...next]; },
    sendUserMessage: async (text: string) => { sent.push(text); branch.push(user(text, `u${branch.length}`)); },
    sendMessage: (message: any, options: any) => { nudges.push({ message, options }); },
    exec: async (command: string, args: string[]) => { execCalls.push([command, ...args]); return execResult(args); },
  };
  const model = { provider: "p", id: "big", reasoning: true };
  const ctx: any = {
    cwd: "/work", hasUI: true, model, signal: undefined,
    isIdle: () => true,
    isProjectTrusted: () => true,
    hasPendingMessages: () => false,
    sessionManager: { getBranch: () => branch },
    modelRegistry: {
      find: (provider: string, id: string) => (provider === "p" && id === "big" ? model : undefined),
      getAvailable: () => [model],
      getApiKeyAndHeaders: async () => ({ ok: options.authOk ?? true }),
    },
    ui: {
      setStatus: (_key: string, text: string | undefined) => statuses.push(text),
      setFooter: (factory: unknown) => footers.push(factory),
      notify: (text: string) => notices.push(text),
      select: async () => undefined,
      confirm: async () => options.confirmChecks ?? true,
    },
  };
  advisor.default(pi as never);
  const emit = async (name: string, event: any = {}) => {
    const results: any[] = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctx));
    return results;
  };
  return {
    tools, ctx, sent, nudges, statuses, footers, notices, execCalls, emit, say, branch: () => branch,
    startRun: (prompt = "next prompt") => emit("before_agent_start", { messageType: "user", prompt }),
    active: () => active,
    command: (name: string, args = "") => commands.get(name).handler(args, ctx),
  };
}

test("/ask keeps the advisor on across runs until it is turned off", async () => {
  writeFileSync(CONFIG, JSON.stringify({ provider: "p", modelId: "big", thinking: "high", splitRatio: 0.4 }));
  const h = executorHarness();
  await h.emit("session_start");
  assert.deepEqual(h.active(), ["read", "bash"]);
  assert.equal(h.statuses.length, 0, "the executor does not use the footer");
  assert.equal(h.footers.length, 0, "the executor does not replace the footer");

  await h.command("ask", "should I split this module?");
  assert.ok(h.active().includes("ask_advisor"));
  assert.match(h.sent[0]!, /should I split this module\?[\s\S]*ask_advisor/);
  assert.equal(h.statuses.length, 0, "mode changes do not write the footer");

  // A task spans many runs; the advisor must survive each settled run.
  await h.emit("agent_settled");
  await h.startRun("continue the task");
  await h.emit("agent_settled");
  assert.ok(h.active().includes("ask_advisor"), "still on after two runs");

  await h.command("advisor", "off");
  assert.deepEqual(h.active(), ["read", "bash"]);
  const result = await h.tools.get("ask_advisor").execute("t", { question: "q" }, undefined, undefined, h.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /off/);

  // Old muscle memory: "once" now means on, not one run.
  await h.command("advisor", "once");
  assert.ok(h.active().includes("ask_advisor"));

  await h.command("advisor", "off");
  await h.command("ask");
  assert.ok(h.active().includes("ask_advisor"));
  assert.equal(h.notices.at(-1), "Advisor: on.", "the advisor stays on, not just for the next run");
});

test("ask_advisor round-trips through the bridge and enforces the per-run cap", async () => {
  writeFileSync(CONFIG, JSON.stringify({ provider: "p", modelId: "big", thinking: "high", splitRatio: 0.4 }));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");

  // Stand-in for the advisor pane: a live process id and a responder loop.
  const fakeAdvisor = spawn("sleep", ["60"], { stdio: "ignore" });
  const bridgeDir = () => {
    const call = h.execCalls.find((args) => args[2] === "run");
    return call ? call[4]!.replace(/^exec '?/, "").replace(/\/launch\.sh'?$/, "") : undefined;
  };
  let seen = "";
  const responder = setInterval(() => {
    const dir = bridgeDir();
    if (!dir) return;
    writeFileSync(join(dir, "heartbeat"), "");
    if (!existsSync(join(dir, "ready.json"))) bridge.writeJsonAtomic(dir, "ready.json", { pid: fakeAdvisor.pid, startedAt: Date.now() });
    const request = bridge.readJson<any>(dir, "request.json");
    if (!request || request.id === seen) return;
    seen = request.id;
    bridge.writeJsonAtomic(dir, "response.json", {
      id: request.id, reply: `answer to R${request.round}: ${request.body.includes("fix the bug") ? "saw context" : "no context"}`,
      steering: [], model: "p/big", usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, cost: 0 },
      durationMs: 1500, completedAt: Date.now(),
    });
  }, 20);

  try {
    const tool = h.tools.get("ask_advisor");
    const first = await tool.execute("t1", { question: "plan ok?" }, undefined, undefined, h.ctx);
    assert.equal(first.isError, undefined);
    assert.match(first.content[0].text, /^\[Advisor R1 · p\/big · 2s · 120 tokens\]\n\nanswer to R1: saw context/);
    const script = readFileSync(join(bridgeDir()!, "launch.sh"), "utf8");
    assert.match(script, /'--model' 'big'/);
    assert.match(script, /'--system-prompt' '.*\/advisor-prompt\.md'/);
    assert.match(readFileSync(join(bridgeDir()!, "advisor-prompt.md"), "utf8"), /Advisor role/);
    assert.equal(existsSync(join(bridgeDir()!, "system-prompt.md")), false, "no generic base prompt is written");

    const second = await tool.execute("t2", { question: "and now?" }, undefined, undefined, h.ctx);
    assert.match(second.content[0].text, /answer to R2: no context/, "later rounds send only new entries");
    assert.equal(h.execCalls.filter((args) => args[2] === "split").length, 1, "the pane is reused");
    assert.equal(h.statuses.length, 0, "the executor never writes an Advisor footer line");

    // Fill the per-run budget regardless of its configured size.
    let answered = 2;
    let capped: { isError?: boolean; content: Array<{ text: string }> } = { content: [] };
    while (answered < 20) {
      capped = await tool.execute(`t${answered + 1}`, { question: "more" }, undefined, undefined, h.ctx);
      if (capped.isError) break;
      answered += 1;
    }
    assert.equal(answered, advisor.loadConfig(CONFIG).maxCalls);
    assert.match(capped.content[0].text, /limit reached/);
    await h.startRun("new run");
    const reset = await tool.execute("t7", { question: "new run", new_topic: true }, undefined, undefined, h.ctx);
    assert.match(reset.content[0].text, /^\[Advisor R1 /);
  } finally {
    clearInterval(responder);
    await h.emit("session_shutdown", { reason: "quit" });
  }
  assert.ok(h.execCalls.some((args) => args[2] === "close" && args[3] === "w1:p9"));
  assert.equal(fakeAdvisor.signalCode ?? "SIGTERM", "SIGTERM");
});

function advisorRoleHarness(dir: string, options: { findModel?: boolean; setModelOk?: boolean } = {}) {
  const handlers = new Map<string, Array<(event: any, ctx: any) => any>>();
  const sent: string[] = [];
  const statuses: Array<string | undefined> = [];
  const footers: Array<(tui: any, theme: any, footerData: any) => any> = [];
  let branch: any[] = [];
  let aborts = 0;
  let active = ["read", "bash", "ask_advisor"];
  const model = { provider: "p", id: "big", reasoning: true };
  const theme = {
    fg: (color: string, text: string) => `${color}:${text}`,
    bold: (text: string) => text,
    getThinkingBorderColor: () => (text: string) => text,
  };
  const pi = {
    on: (name: string, handler: any) => handlers.set(name, [...(handlers.get(name) ?? []), handler]),
    setActiveTools: (next: string[]) => { active = [...next]; },
    getActiveTools: () => [...active],
    setModel: async () => options.setModelOk ?? true,
    getThinkingLevel: () => "off",
    setThinkingLevel() {},
    sendUserMessage: async (text: string) => {
      sent.push(text);
      branch.push(user(text, `u${branch.length}`));
    },
  };
  const ctx = {
    mode: "tui",
    cwd: "/work",
    model,
    isIdle: () => true,
    abort: () => { aborts += 1; },
    getContextUsage: () => ({ tokens: 100, contextWindow: 1_000 }),
    sessionManager: { getBranch: () => branch },
    modelRegistry: { find: () => (options.findModel === false ? undefined : model) },
    ui: {
      notify() {},
      setStatus: (_key: string, text?: string) => statuses.push(text),
      setFooter: (factory: any) => footers.push(factory),
      theme,
    },
  };
  advisor.registerAdvisorRole(pi as never, dir);
  const emit = async (name: string, event: any = {}) => {
    const results: any[] = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctx));
    return results;
  };
  const renderFooter = (width = 80): string[] => {
    const factory = footers.at(-1);
    if (!factory) return [];
    return factory({ requestRender() {} }, theme, {
      getGitBranch: () => "main",
      getExtensionStatuses: () => new Map<string, string>(),
      onBranchChange: () => () => {},
    }).render(width);
  };
  return {
    emitted: emit, sent, statuses, renderFooter, active: () => active, aborts: () => aborts,
    answer: (text: string) => branch.push(assistant(text)),
  };
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 3_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = read();
    if (value !== undefined) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for the advisor role");
}

function roleRequest(id: string) {
  return {
    id, round: 1, fresh: true, createdAt: Date.now(),
    model: { provider: "p", modelId: "big", thinking: "high" },
    body: `${bridge.requestMarker(id)} · R1\n\n## Question\n\nq`,
  };
}

test("advisor role accepts a request, sends it, and answers on settle", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-role-"));
  const h = advisorRoleHarness(dir);
  try {
    await h.emitted("session_start");
    assert.ok(existsSync(join(dir, "ready.json")));
    assert.ok(existsSync(join(dir, "heartbeat")), "heartbeat for liveness checks");
    assert.deepEqual(h.active(), [], "the advisor plans; it runs no tools");
    const [blocked] = await h.emitted("tool_call", { toolName: "read", input: { path: "a.ts" } });
    assert.equal(blocked?.block, true, "even read is blocked");

    bridge.writeJsonAtomic(dir, "request.json", roleRequest("r-1"));
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.sent[0]!, /^\[Advisor request r-1\]/);
    assert.equal(bridge.readJson<{ id: string }>(dir, "accepted.json")?.id, "r-1");

    h.answer("Use plan B.");
    await h.emitted("agent_settled");
    const response = bridge.readJson<any>(dir, "response.json");
    assert.equal(response.id, "r-1");
    assert.equal(response.reply, "Use plan B.");

    await h.emitted("session_shutdown");
    assert.equal(existsSync(join(dir, "ready.json")), false);
  } finally {
    // Stop the role's timers even when an assertion fails, or node never exits.
    await h.emitted("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("advisor role reports an unavailable model instead of hanging", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-role-"));
  const h = advisorRoleHarness(dir, { findModel: false });
  try {
    await h.emitted("session_start");
    bridge.writeJsonAtomic(dir, "request.json", roleRequest("r-2"));
    const response = await waitFor(() => bridge.tryReadJson<any>(dir, "response.json"));
    assert.match(response.error, /not available/);
    assert.equal(response.id, "r-2");
    assert.match(h.renderFooter()[0]!, /^error:● /, "the pane shows the error dot on its first line");
    assert.equal(h.renderFooter().length, 1, "the dot does not add a status line");
    assert.deepEqual(h.statuses, [], "the pane does not use the status line");
  } finally {
    await h.emitted("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("advisor role aborts its turn when the executor cancels", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-role-"));
  const h = advisorRoleHarness(dir);
  try {
    await h.emitted("session_start");
    assert.match(h.renderFooter()[0]!, /^success:● /, "the pane starts ready");
    bridge.writeJsonAtomic(dir, "request.json", roleRequest("r-3"));
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.renderFooter()[0]!, /^warning:● /, "the pane shows the working dot");
    bridge.writeJsonAtomic(dir, "cancel.json", { id: "r-3" });
    await waitFor(() => (h.aborts() > 0 ? true : undefined));
    assert.equal(bridge.readJson(dir, "response.json"), undefined);
    assert.equal(h.renderFooter().length, 1, "the pane shows only the first footer line");
    assert.match(h.renderFooter()[0]!, /^success:● /, "the dot returns to ready");
  } finally {
    await h.emitted("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("advisor role ignores a request cancelled before its first poll", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-role-"));
  const h = advisorRoleHarness(dir);
  try {
    await h.emitted("session_start");
    bridge.writeJsonAtomic(dir, "request.json", roleRequest("r-cancel"));
    bridge.writeJsonAtomic(dir, "cancel.json", { id: "r-cancel" });
    await new Promise((resolve) => setTimeout(resolve, 700));
    assert.equal(h.sent.length, 0, "a cancelled request is never sent");
    assert.equal(existsSync(join(dir, "request.json")), false, "the cancelled request is removed");
  } finally {
    await h.emitted("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parallel ask_advisor calls share the bridge without clobbering", async () => {
  writeFileSync(CONFIG, JSON.stringify({ provider: "p", modelId: "big", thinking: "high", splitRatio: 0.4 }));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");

  const fakeAdvisor = spawn("sleep", ["60"], { stdio: "ignore" });
  const bridgeDir = () => {
    const call = h.execCalls.find((args) => args[2] === "run");
    return call ? call[4]!.replace(/^exec '?/, "").replace(/\/launch\.sh'?$/, "") : undefined;
  };
  const answered = new Set<string>();
  const bodies: string[] = [];
  const responder = setInterval(() => {
    const dir = bridgeDir();
    if (!dir) return;
    writeFileSync(join(dir, "heartbeat"), "");
    if (!existsSync(join(dir, "ready.json"))) {
      bridge.writeJsonAtomic(dir, "ready.json", { pid: fakeAdvisor.pid, startedAt: Date.now() });
    }
    const request = bridge.tryReadJson<any>(dir, "request.json");
    if (!request || answered.has(request.id)) return;
    answered.add(request.id);
    bodies.push(request.body);
    bridge.writeJsonAtomic(dir, "response.json", {
      id: request.id, reply: `answered ${request.id} R${request.round}`, steering: [], model: "p/big",
      usage: bridge.emptyUsage(), durationMs: 10, completedAt: Date.now(),
    });
  }, 20);

  try {
    const tool = h.tools.get("ask_advisor");
    const [first, second] = await Promise.all([
      tool.execute("p1", { question: "first" }, undefined, undefined, h.ctx),
      tool.execute("p2", { question: "second" }, undefined, undefined, h.ctx),
    ]);
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    assert.match(first.content[0].text, /R1/);
    assert.match(second.content[0].text, /R2/);
    assert.notEqual(answered.size, 0);
    assert.equal(h.execCalls.filter((args) => args[2] === "split").length, 1);
  } finally {
    clearInterval(responder);
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("ask_advisor sends the executor's evidence and asks for a report back", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  const fake = startFakeAdvisor(h, 0, () => "**Decision:** use B.\n**Plan:**\n1. edit a.ts\n**Report back:** test output");
  try {
    const tool = h.tools.get("ask_advisor");
    assert.ok(tool.parameters.properties.evidence, "the executor can pass evidence");
    assert.equal(tool.parameters.properties.hint_files, undefined, "the advisor cannot read hinted files");
    const result = await tool.execute("e1", {
      question: "A or B?", evidence: "src/a.ts:10-12\nfunction add(a, b) { return a - b }",
    }, undefined, undefined, h.ctx);
    assert.equal(result.isError, undefined);
    assert.match(fake.bodies[0]!, /## Evidence from the executor\n\nsrc\/a\.ts:10-12\nfunction add/);
    assert.ok(fake.bodies[0]!.indexOf("## Evidence") < fake.bodies[0]!.indexOf("## Question"));
    assert.match(result.content[0].text, /use B/);
    assert.match(result.content[0].text, /call ask_advisor again with the results in `evidence`/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("NEXT lines are read outside fences, and the last one wins", () => {
  assert.equal(bridge.parseNext("1. **Decision** — A\n\nNEXT: CONTINUE"), "continue");
  assert.equal(bridge.parseNext("**NEXT:** DONE"), "done");
  assert.equal(bridge.parseNext("4. NEXT: `ASK_USER`"), "ask_user");
  assert.equal(bridge.parseNext("```\nNEXT: DONE\n```\nNEXT: CONTINUE"), "continue");
  assert.equal(bridge.parseNext("NEXT: CONTINUE\n...\nNEXT: DONE"), "done");
  assert.equal(bridge.parseNext("I will say NEXT: DONE later"), undefined);
  assert.equal(bridge.parseNext("no marker"), undefined);
});

test("/ask sends the agent back to the advisor until it says done or ask the user", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  const replies = ["Plan A.\nNEXT: CONTINUE", "Need scope.\nNEXT: ASK_USER", "Plan B.", "All proven.\nNEXT: DONE"];
  const fake = startFakeAdvisor(h, 0, () => replies.shift());
  const stopped = (text = "Should I proceed?") => ({
    messages: [{ role: "assistant", stopReason: "stop", content: [{ type: "text", text }] }],
  });
  const ask = (id: string) => h.tools.get("ask_advisor").execute(id, { question: "next?" }, undefined, undefined, h.ctx);
  try {
    await h.command("ask", "implement the goal");
    assert.match(h.sent[0]!, /implement the goal[\s\S]*NEXT: DONE/);
    await h.startRun(h.sent[0]!);

    // Stopping before any consultation is sent back to the advisor.
    await h.emit("agent_end", stopped());
    assert.equal(h.nudges.length, 1);
    assert.deepEqual(h.nudges[0]!.options, { deliverAs: "followUp", triggerTurn: true });
    assert.match(h.nudges[0]!.message.content, /not consulted the advisor/);

    const first = await ask("d1");
    assert.match(first.content[0].text, /Ask the advisor, not the user/);
    assert.equal(first.details.next, "continue");
    // The agent stopped to ask the user instead of reporting back.
    await h.emit("agent_end", stopped());
    assert.equal(h.nudges.length, 2);
    assert.match(h.nudges[1]!.message.content, /results of its last plan/);

    const second = await ask("d2");
    assert.match(second.content[0].text, /needs the user's decision/);
    await h.emit("agent_end", stopped("Which scope do you want?"));
    assert.equal(h.nudges.length, 2, "ASK_USER waits for the human");

    // The human answers; the drive resumes and a missing NEXT means continue.
    await h.startRun("only the CLI");
    const third = await ask("d3");
    assert.equal(third.details.next, "continue");
    await h.emit("agent_end", stopped());
    assert.equal(h.nudges.length, 3);

    const fourth = await ask("d4");
    assert.match(fourth.content[0].text, /considers the task done/);
    await h.emit("agent_end", stopped("Done."));
    await h.startRun("unrelated question");
    await h.emit("agent_end", stopped());
    assert.equal(h.nudges.length, 3, "DONE ends the drive");
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("the drive stops on Esc, after ignored nudges, and never without /ask", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  const end = (stopReason = "stop") => h.emit("agent_end", { messages: [{ role: "assistant", stopReason, content: [] }] });

  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  await end();
  assert.equal(h.nudges.length, 0, "/advisor on alone does not drive the task");

  await h.command("ask", "implement the goal");
  await h.startRun(h.sent.at(-1)!);
  await end();
  await end();
  await end();
  assert.equal(h.nudges.length, 2, "two ignored nudges end the drive");
  assert.match(h.notices.at(-1)!, /did not report back/);
  await end();
  assert.equal(h.nudges.length, 2);

  await h.command("ask", "again");
  await h.startRun(h.sent.at(-1)!);
  await end("aborted");
  await end();
  assert.equal(h.nudges.length, 2, "Esc hands the task back to the user");

  await h.command("ask", "and again");
  await h.startRun(h.sent.at(-1)!);
  await h.command("advisor", "off");
  await end();
  assert.equal(h.nudges.length, 2, "turning the advisor off ends the drive");
});

test("advisor role hides earlier rounds after a new topic", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-advisor-role-"));
  const h = advisorRoleHarness(dir);
  try {
    await h.emitted("session_start");
    const raw = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });
    const before = await h.emitted("context", { messages: [raw("user", "old round"), raw("assistant", "old answer")] });
    assert.equal(before[0], undefined, "no new topic yet");

    bridge.writeJsonAtomic(dir, "request.json", roleRequest("r-9"));
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    const marker = bridge.requestMarker("r-9");
    const results = await h.emitted("context", {
      messages: [raw("user", "old round"), raw("assistant", "old answer"), raw("user", `${marker} · R1\n\nq`)],
    });
    assert.equal(results[0].messages.length, 1);
    assert.match((results[0].messages[0] as any).content[0].text, /^\[Advisor request r-9\]/);
  } finally {
    await h.emitted("session_shutdown");
    rmSync(dir, { recursive: true, force: true });
  }
});

const CONFIG_BASE = {
  provider: "p", modelId: "big", thinking: "high", splitRatio: 0.4,
  maxCalls: 8, timeoutSeconds: 1_800, queueWaitSeconds: 120, contextChars: 24_000,
};

function startFakeAdvisor(
  h: ReturnType<typeof executorHarness>,
  replyDelayMs = 0,
  /** Return undefined to leave the request unanswered. */
  reply?: (request: { id: string; body: string }) => string | undefined,
) {
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  const bridgeDir = () => {
    const call = h.execCalls.find((args) => args[2] === "run");
    return call ? call[4]!.replace(/^exec '?/, "").replace(/\/launch\.sh'?$/, "") : undefined;
  };
  const answered = new Set<string>();
  const bodies: string[] = [];
  const timer = setInterval(() => {
    const dir = bridgeDir();
    if (!dir) return;
    writeFileSync(join(dir, "heartbeat"), "");
    if (!existsSync(join(dir, "ready.json"))) {
      bridge.writeJsonAtomic(dir, "ready.json", { pid: child.pid, startedAt: Date.now() });
    }
    const request = bridge.tryReadJson<any>(dir, "request.json");
    if (!request || answered.has(request.id)) return;
    answered.add(request.id);
    bodies.push(request.body);
    const text = reply ? reply(request) : `answer ${request.id}`;
    if (text === undefined) return;
    const write = () => bridge.writeJsonAtomic(dir, "response.json", {
      id: request.id, reply: text, steering: [], model: "p/big",
      usage: bridge.emptyUsage(), durationMs: 10, completedAt: Date.now(),
    });
    if (replyDelayMs > 0) setTimeout(write, replyDelayMs);
    else write();
  }, 20);
  return {
    child,
    bodies,
    stop: () => {
      clearInterval(timer);
      child.kill("SIGTERM");
    },
  };
}

test("missing credentials fail before the pane starts", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness({ authOk: false });
  await h.emit("session_start");
  await h.command("advisor", "on");
  try {
    const result = await h.tools.get("ask_advisor").execute("c1", { question: "q" }, undefined, undefined, h.ctx);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /No credentials for p/);
    assert.equal(h.execCalls.length, 0, "no pane is opened without credentials");
  } finally {
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("the per-run cap comes from config", async () => {
  writeFileSync(CONFIG, JSON.stringify({ ...CONFIG_BASE, maxCalls: 1 }));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  const fake = startFakeAdvisor(h);
  try {
    const tool = h.tools.get("ask_advisor");
    const first = await tool.execute("a1", { question: "one" }, undefined, undefined, h.ctx);
    assert.equal(first.isError, undefined);
    const second = await tool.execute("a2", { question: "two" }, undefined, undefined, h.ctx);
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /limit reached: 1 calls/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a second call fails fast when the queue wait is zero", async () => {
  writeFileSync(CONFIG, JSON.stringify({ ...CONFIG_BASE, queueWaitSeconds: 0 }));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  const fake = startFakeAdvisor(h, 500);
  try {
    const tool = h.tools.get("ask_advisor");
    const [first, second] = await Promise.all([
      tool.execute("q1", { question: "one" }, undefined, undefined, h.ctx),
      tool.execute("q2", { question: "two" }, undefined, undefined, h.ctx),
    ]);
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /still running/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("the advisor plans acceptance checks, and their output decides", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: PASS\n\nThe check prints 5, so add works.";
    if (request.body.includes("· checks")) return 'Run this:\n\n```sh\n$ python -c "print(2+3)"\n```';
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));

    assert.equal(h.sent.length, 1, "the agent is asked to run the checks");
    assert.match(h.sent[0]!, /python -c "print\(2\+3\)"/);
    const plan = fake.bodies.find((body) => body.includes("· checks"));
    assert.match(plan!, /## Files this run changed\n\n- src\/calc\.py/);
    assert.ok(!plan!.includes("## Workspace changes"), "no diff is sent");

    await h.startRun(h.sent.at(-1)!);
    await h.emit("tool_result", {
      toolName: "bash", input: { command: 'python -c "print(2+3)"' }, isError: false,
      content: [{ type: "text", text: "5" }],
    });
    h.say("checks pass: 5");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));

    const verdict = fake.bodies.find((body) => body.includes("· verdict"));
    assert.match(verdict!, /## Task\n\nfix the bug/);
    assert.doesNotMatch(verdict!, /The advisor set acceptance checks/);
    assert.match(verdict!, /## Acceptance checks requested[\s\S]*python -c "print\(2\+3\)"/);
    assert.match(verdict!, /## Acceptance check results[\s\S]*python -c "print\(2\+3\)"` — exit 0[\s\S]*```\n5\n```/);
    assert.match(verdict!, /Commands run in this run[\s\S]*```\n5\n```/);
    assert.equal(h.sent.length, 1, "PASS sends nothing back");
    assert.ok(h.notices.some((notice) => /review: PASS/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("the review task keeps steering messages from the same run", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  h.branch().push(user("also keep it read-only", "u-follow"));
  const fake = startFakeAdvisor(h, 0, (request) => (
    request.body.includes("· checks") ? "VERDICT: PASS" : "answer"
  ));
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    const checks = fake.bodies.find((body) => body.includes("· checks"));
    assert.match(checks!, /## Task\n\nfix the bug\n\nalso keep it read-only/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a verdict token in a check command does not skip the checks", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· checks")) return '```sh\ngrep -q "VERDICT: FAIL" out.txt\n```';
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.sent[0]!, /^The advisor set acceptance checks/);
    assert.match(h.sent[0]!, /grep -q "VERDICT: FAIL" out\.txt/);
    assert.ok(!h.notices.some((notice) => /review: (PASS|FAIL)/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("an unparsable checks reply gets one corrective retry", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  let checkReplies = 0;
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· checks")) {
      checkReplies += 1;
      return checkReplies === 1 ? "I need to look at this more carefully." : "```sh\nprintf ok\n```";
    }
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.sent[0]!, /^The advisor set acceptance checks/);
    const checksBodies = fake.bodies.filter((body) => body.includes("· checks"));
    assert.equal(checksBodies.length, 2);
    assert.match(checksBodies[1]!, /## Format reminder/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a continuation agent_start does not erase this run's edits", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => (
    request.body.includes("· checks") ? "VERDICT: PASS" : "answer"
  ));
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    // Pi emits agent_start again for retries, overflow recovery, and loop
    // follow-ups; that is not a new run and must not discard changedThisRun.
    await h.emit("agent_start");
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    assert.ok(h.notices.some((notice) => /review: PASS/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a continuation agent_start does not abort a running review", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: PASS";
    if (request.body.includes("· checks")) return "```sh\nprintf ok\n```";
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));

    await h.startRun(h.sent.at(-1)!);
    await h.emit("agent_start");
    await h.emit("agent_start");
    await h.emit("tool_result", {
      toolName: "bash", input: { command: "printf ok" }, isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    h.say("checks report");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    assert.ok(h.notices.some((notice) => /review: PASS/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a direct checks FAIL keeps the original files for the next round", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  let checkReplies = 0;
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: PASS";
    if (request.body.includes("· checks")) {
      checkReplies += 1;
      return checkReplies === 1 ? "VERDICT: FAIL" : "```sh\nprintf ok\n```";
    }
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/first.py" }, isError: false });
    h.say("changed first");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.sent[0]!, /^The advisor reviewed your finished work/);

    await h.startRun(h.sent.at(-1)!);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/second.py" }, isError: false });
    h.say("changed second");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 1 ? true : undefined));
    assert.match(h.sent[1]!, /^The advisor set acceptance checks/);

    const checksBodies = fake.bodies.filter((body) => body.includes("· checks"));
    assert.match(checksBodies.at(-1)!, /- src\/first\.py/);
    assert.match(checksBodies.at(-1)!, /- src\/second\.py/);

    await h.startRun(h.sent.at(-1)!);
    await h.emit("tool_result", {
      toolName: "bash", input: { command: "printf ok" }, isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    h.say("checks report");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    const verdict = fake.bodies.find((body) => body.includes("· verdict"));
    assert.match(verdict!, /- src\/first\.py/);
    assert.match(verdict!, /- src\/second\.py/);
    assert.match(verdict!, /printf ok` — exit 0/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("unsafe checks are dropped, shown to you, and reported to the advisor", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: PASS";
    if (request.body.includes("· checks")) return "```sh\nprintf ok\ngit push origin main\ngit clean -fd\n```";
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length > 0 ? true : undefined));
    assert.match(h.sent[0]!, /printf ok/);
    assert.doesNotMatch(h.sent[0]!, /git push/);
    assert.ok(h.notices.some((notice) => /unsafe check/.test(notice)), h.notices.join(" | "));

    await h.startRun(h.sent.at(-1)!);
    await h.emit("tool_result", {
      toolName: "bash", input: { command: "printf ok" }, isError: false,
      content: [{ type: "text", text: "ok" }],
    });
    h.say("checks report");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    const verdict = fake.bodies.find((body) => body.includes("· verdict"));
    assert.match(verdict!, /## Checks dropped as unsafe[\s\S]*git push origin main/);
    assert.match(verdict!, /## Checks dropped as unsafe[\s\S]*git clean -fd/);
    assert.match(verdict!, /## Acceptance check results[\s\S]*printf ok` — exit 0/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("unapproved acceptance checks are not sent to the agent", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness({ confirmChecks: false });
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· checks")) return "```sh\nprintenv SECRET\n```";
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /not approved/.test(notice)) ? true : undefined));
    assert.equal(h.sent.length, 0, "no command runs without approval");
    assert.ok(h.notices.some((notice) => /not approved/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("an aborted run is not reviewed", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h);
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("partial", "aborted");
    await h.emit("agent_settled");
    assert.ok(!h.notices.some((notice) => /review/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a failing verdict goes back with the checks to re-run, twice at most", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: FAIL\n\nsrc/calc.py:2 is still wrong.";
    if (request.body.includes("· checks")) return "```sh\nprintf ok\n```";
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (h.sent.length >= 1 ? true : undefined));
    assert.equal(h.sent.length, 1);

    const failOnce = async () => {
      await h.startRun(h.sent.at(-1)!);
      await h.emit("tool_result", { toolName: "edit", input: { path: "src/extra.py" }, isError: false });
      await h.emit("tool_result", { toolName: "bash", input: { command: "printf ok" }, isError: false, content: [{ type: "text", text: "ok" }] });
      h.say("checks report");
      await h.emit("agent_settled");
    };

    await failOnce();
    await waitFor(() => (h.sent.length >= 2 ? true : undefined));
    assert.equal(h.sent.length, 2);
    assert.match(h.sent[1]!, /VERDICT: FAIL/);
    assert.match(h.sent[1]!, /re-run these acceptance checks[\s\S]*printf ok/);

    await failOnce();
    await waitFor(() => (h.sent.length >= 3 ? true : undefined));
    assert.equal(h.sent.length, 3, "the second failure allows one more fix");
    const latestVerdict = [...fake.bodies].reverse().find((body) => body.includes("· verdict"));
    assert.match(latestVerdict!, /src\/extra\.py/, "a fix round's new file joins the verdict evidence");
    await failOnce();
    await waitFor(() => (h.notices.some((notice) => /still FAIL after 2/.test(notice)) ? true : undefined));
    assert.equal(h.sent.length, 3, "the third failure stops the loop");
    assert.ok(h.notices.some((notice) => /still FAIL after 2/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a successful bash write is reviewed", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => (
    request.body.includes("· checks") ? "VERDICT: PASS" : "answer"
  ));
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", {
      toolName: "bash", input: { command: "sed -i 's/a/b/' src/calc.py" }, isError: false,
      content: [{ type: "text", text: "" }],
    });
    h.say("edited with sed");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    assert.ok(h.notices.some((notice) => /review: PASS/.test(notice)), h.notices.join(" | "));
    const checks = fake.bodies.find((body) => body.includes("· checks"));
    assert.match(checks!, /## Files this run changed\n\n\(Bash commands also changed the workspace/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a failed edit is not reviewed", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h);
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", {
      toolName: "edit", input: { path: "src/calc.py" }, isError: true,
      content: [{ type: "text", text: "blocked" }],
    });
    h.say("could not edit");
    await h.emit("agent_settled");
    assert.ok(!h.notices.some((notice) => /review/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("agent_settled does not wait for a slow advisor", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 300, (request) => (
    request.body.includes("· checks") ? "VERDICT: PASS" : "answer"
  ));
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    const started = Date.now();
    await h.emit("agent_settled");
    assert.ok(Date.now() - started < 200, `settled returned in ${Date.now() - started}ms`);
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

/** Run the review up to the verdict request: edit, approve the checks, and report them. */
async function reachVerdict(
  h: ReturnType<typeof executorHarness>,
  report: Array<{ command: string; output: string; isError?: boolean }>,
) {
  await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
  await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
  h.say("changed add()");
  await h.emit("agent_settled");
  await waitFor(() => (h.sent.length > 0 ? true : undefined));
  await h.startRun(h.sent.at(-1)!);
  for (const entry of report) {
    await h.emit("tool_result", {
      toolName: "bash", input: { command: entry.command }, isError: entry.isError ?? false,
      content: [{ type: "text", text: entry.output }],
    });
  }
  h.say("checks report");
  await h.emit("agent_settled");
}

test("a new prompt withdraws a pending verdict and frees the bridge", async () => {
  writeFileSync(CONFIG, JSON.stringify({ ...CONFIG_BASE, queueWaitSeconds: 3 }));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return undefined;
    if (request.body.includes("· checks")) return "```sh\nprintf ok\n```";
    return "answer";
  });
  try {
    await reachVerdict(h, [{ command: "printf ok", output: "ok" }]);
    await waitFor(() => (fake.bodies.some((body) => body.includes("· verdict")) ? true : undefined));

    await h.startRun("a different task");
    const result = await h.tools.get("ask_advisor").execute("t2", { question: "next?" }, undefined, undefined, h.ctx);
    assert.equal(result.isError, undefined, result.content[0].text);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a review says the pane closed instead of timing out", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· checks")) return undefined;
    return "answer";
  });
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", { toolName: "edit", input: { path: "src/calc.py" }, isError: false });
    h.say("changed add()");
    await h.emit("agent_settled");
    await waitFor(() => (fake.bodies.some((body) => body.includes("· checks")) ? true : undefined));
    fake.child.kill("SIGKILL");
    const notice = await waitFor(() => h.notices.find((text) => /Advisor review failed/.test(text)), 6_000);
    assert.match(notice, /pane closed/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("checks run together or with extra spaces still count as run", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) return "VERDICT: PASS";
    if (request.body.includes("· checks")) return "```sh\nprintf one\nprintf two\nnpm test\n```";
    return "answer";
  });
  try {
    await reachVerdict(h, [
      { command: "printf one && printf two", output: "onetwo" },
      { command: "npm  test", output: `${"ok\n".repeat(1_000)}# fail 1\n# pass 41`, isError: true },
    ]);
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    assert.match(h.sent[0]!, /in its own bash call/);
    const verdict = fake.bodies.find((body) => body.includes("· verdict"))!;
    assert.doesNotMatch(verdict, /NOT RUN/);
    assert.match(verdict, /1\. `printf one` — ran within `printf one && printf two`, exit 0/);
    assert.match(verdict, /2\. `printf two` — ran within `printf one && printf two`, exit 0/);
    assert.match(verdict, /3\. `npm test` — FAILED[\s\S]*# fail 1\n# pass 41/, "the end of long output survives");
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a verdict reply without a verdict line gets one corrective retry", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  let verdictReplies = 0;
  const fake = startFakeAdvisor(h, 0, (request) => {
    if (request.body.includes("· verdict")) {
      verdictReplies += 1;
      return verdictReplies === 1 ? "1. **Decision** — the fix holds." : "VERDICT: PASS";
    }
    if (request.body.includes("· checks")) return "```sh\nprintf ok\n```";
    return "answer";
  });
  try {
    await reachVerdict(h, [{ command: "printf ok", output: "ok" }]);
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
    const verdicts = fake.bodies.filter((body) => body.includes("· verdict"));
    assert.equal(verdicts.length, 2);
    assert.match(verdicts[1]!, /## Format reminder/);
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a flagged bash write such as mkdir -p is reviewed", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h, 0, (request) => (
    request.body.includes("· checks") ? "VERDICT: PASS" : "answer"
  ));
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    await h.emit("tool_result", {
      toolName: "bash", input: { command: "mkdir -p build && rm -f build/old" }, isError: false,
      content: [{ type: "text", text: "" }],
    });
    h.say("made the build dir");
    await h.emit("agent_settled");
    await waitFor(() => (h.notices.some((notice) => /review: PASS/.test(notice)) ? true : undefined));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});

test("a run without edits is not reviewed", async () => {
  writeFileSync(CONFIG, JSON.stringify(CONFIG_BASE));
  const h = executorHarness();
  await h.emit("session_start");
  await h.command("advisor", "on");
  await h.startRun("fix the bug");
  const fake = startFakeAdvisor(h);
  try {
    await h.tools.get("ask_advisor").execute("t1", { question: "how?" }, undefined, undefined, h.ctx);
    h.say("no edits");
    await h.emit("agent_settled");
    assert.ok(!h.notices.some((notice) => /review/.test(notice)), h.notices.join(" | "));
  } finally {
    fake.stop();
    await h.emit("session_shutdown", { reason: "quit" });
  }
});
