/**
 * Executor persistence, after pi-subagents: session files, the record entry in
 * the coordinator's session, history across restarts, eviction, and resume.
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { ExecutorRegistry } from "../profiles/core/executor-registry.ts";
import type { ExecutorSession, SessionFactory, SessionRequest } from "../profiles/core/executor-runtime.ts";
import { chooseSessionManager, savedConversation } from "../profiles/core/executor-session.ts";
import {
  cap, findRecordEntry, readRecordEntries, RECORD_ENTRY_TYPE, REPORT_CAP, TASK_CAP, type ExecutorRecordEntry,
} from "../profiles/core/record-entry.ts";
import { ExecutorViewer } from "../profiles/ui/viewer.ts";
import { createExtensionHarness } from "./helpers/extension.ts";
import { installPrompts } from "./helpers/profile-prompts.ts";

const paint = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const ESC = "\x1b";
const ENTER = "\r";
const USAGE = {
  input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const entry = (sessionId: string, startedAt: number, extra: Partial<ExecutorRecordEntry> = {}): ExecutorRecordEntry => ({
  sessionId, label: `job ${sessionId}`, task: "t", status: "completed", startedAt, turns: 1, toolCalls: 0, tokens: 0,
  model: "m", thinking: "off", ...extra,
});
const custom = (data: unknown, customType = RECORD_ENTRY_TYPE) => ({ type: "custom", customType, data });

function reply(text: string): AssistantMessage {
  return { role: "assistant", content: [{ type: "text", text }], api: "x", provider: "p", model: "m", usage: USAGE, stopReason: "stop", timestamp: 0 };
}

/** A factory whose sessions answer at once and look persisted, so tests need no model. */
function fakeFactory(options: { persist?: boolean } = {}) {
  const requests: SessionRequest[] = [];
  let count = 0;
  const factory: SessionFactory = {
    async create(request) {
      requests.push(request);
      count += 1;
      const id = request.resumeSessionFile ? `resumed-${count}` : `sess-${count}`;
      const persisted = request.resumeSessionFile ? true : options.persist ?? request.persistSession;
      const messages: any[] = [];
      const listeners = new Set<(event: any) => void>();
      return {
        messages,
        sessionFile: persisted ? (request.resumeSessionFile ?? `/sessions/${id}.jsonl`) : undefined,
        sessionId: request.resumeSessionFile ? request.resumeSessionFile.replace(/^.*\/|\.jsonl$/g, "") : id,
        subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
        async prompt(text) {
          messages.push({ role: "user", content: text, timestamp: 0 });
          const message = reply(`report for ${text}`);
          messages.push(message);
          for (const listener of listeners) listener({ type: "message_end", message });
          for (const listener of listeners) listener({ type: "turn_end", message, toolResults: [] });
        },
        async steer() {},
        async abort() {},
        dispose() {},
      } as ExecutorSession;
    },
  };
  return { factory, requests };
}

function orchestrator(t: { after(fn: () => void): void }, config: unknown = {}, factoryOptions: { persist?: boolean } = {}) {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-persist-"));
  t.after(() => rmSync(agentDir, { recursive: true, force: true }));
  installPrompts(agentDir);
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify(config));
  const fake = fakeFactory(factoryOptions);
  const opened: string[] = [];
  return import("../profiles/orchestrator.ts").then(({ default: profile }) => {
    const harness = createExtensionHarness(((pi: any) => profile(pi, {
      agentDir,
      sessions: () => fake.factory,
      openSaved: (file) => {
        opened.push(file);
        return { messages: [{ role: "user", content: `saved ${file}`, timestamp: 0 }], subscribe: () => () => {}, prompt: async () => {}, steer: async () => undefined, abort: async () => {}, dispose() {} } as never;
      },
    })) as never);
    harness.ctx.modelRegistry.getAll = () => [{ id: "cheap", provider: "scripted", reasoning: false }];
    harness.ctx.model = { id: "cheap", provider: "scripted" };
    const delegate = (params: Record<string, unknown>) =>
      harness.tools.get("delegate_executor").execute("call", params, undefined, undefined, harness.ctx);
    const manage = (params: Record<string, unknown>) =>
      harness.tools.get("manage_executors").execute("manage", params, undefined, undefined, harness.ctx);
    return { harness, delegate, manage, fake, opened };
  });
}

test("the factory persists into the coordinator's session dir with its parent, or stays in memory", () => {
  const calls: unknown[][] = [];
  const managers = {
    create: (...args: unknown[]) => { calls.push(["create", ...args]); return "created"; },
    inMemory: (...args: unknown[]) => { calls.push(["inMemory", ...args]); return "memory"; },
    open: (...args: unknown[]) => { calls.push(["open", ...args]); return { getHeader: () => ({ parentSession: "/coord/a.jsonl" }), getCwd: () => "/old" }; },
    forkFrom: (...args: unknown[]) => { calls.push(["forkFrom", ...args]); return "forked"; },
  };
  assert.equal(chooseSessionManager(managers as never, { cwd: "/w", persistSession: true }, "/coord/a.jsonl", "/dir"), "created");
  assert.deepEqual(calls.at(-1), ["create", "/w", "/dir", { parentSession: "/coord/a.jsonl" }]);
  assert.equal(chooseSessionManager(managers as never, { cwd: "/w", persistSession: true }, undefined, "/dir"), "created",
    "a coordinator without a session file still persists");
  assert.deepEqual(calls.at(-1), ["create", "/w", "/dir", { parentSession: undefined }]);
  assert.equal(chooseSessionManager(managers as never, { cwd: "/w", persistSession: false }, "/coord/a.jsonl", "/dir"), "memory");
  assert.deepEqual(calls.at(-1), ["inMemory", "/w"]);

  const same = chooseSessionManager(managers as never, { cwd: "/w", resumeSessionFile: "/s/x.jsonl" }, "/coord/a.jsonl", "/dir");
  assert.equal(typeof same, "object", "the owner resumes in place");
  assert.equal(chooseSessionManager(managers as never, { cwd: "/w", resumeSessionFile: "/s/x.jsonl" }, "/coord/b.jsonl", "/dir"), "forked");
  assert.deepEqual(calls.at(-1), ["forkFrom", "/s/x.jsonl", "/old", "/dir", { parentSession: "/coord/b.jsonl" }]);
});

test("record entries: capped, validated, latest per conversation, oldest first", () => {
  assert.equal(cap("x".repeat(TASK_CAP + 10), TASK_CAP).length, TASK_CAP);
  assert.equal(cap("short", REPORT_CAP), "short");
  const branch = [
    custom(entry("b", 20)),
    custom(entry("a", 10, { outcome: "first" })),
    custom({ sessionId: "x" }),
    custom(entry("z", 1), "subagents:record"),
    { type: "message", message: {} },
    custom(entry("a", 10, { outcome: "resumed" })),
  ];
  const read = readRecordEntries(branch);
  assert.deepEqual(read.map((item) => [item.sessionId, item.outcome]), [["a", "resumed"], ["b", undefined]]);
  assert.equal((findRecordEntry(read, "a") as ExecutorRecordEntry).sessionId, "a");
  assert.deepEqual(findRecordEntry([entry("abc1", 0), entry("abc2", 0)], "abc"), { ambiguous: ["abc1", "abc2"] });
  assert.equal((findRecordEntry([entry("abc1", 0), entry("xyz", 0)], "ab") as ExecutorRecordEntry).sessionId, "abc1");
  assert.equal(findRecordEntry(read, "nope"), undefined);
});

test("each finished run appends one entry with its transcript, and the result names the file", async (t) => {
  const { harness, delegate } = await orchestrator(t);
  await harness.emit("session_start", { reason: "startup" });
  const result = await delegate({ label: "Fix parser", task: "x".repeat(TASK_CAP + 500) });
  const text = result.content[0].text as string;
  assert.match(text, /transcript: \/sessions\/sess-1\.jsonl/);
  assert.match(text, /resume handle: sess-1/);
  const recorded = harness.entries.filter((item) => item.customType === RECORD_ENTRY_TYPE);
  assert.equal(recorded.length, 1);
  const data = recorded[0].data as ExecutorRecordEntry;
  assert.equal(data.sessionId, "sess-1");
  assert.equal(data.sessionFile, "/sessions/sess-1.jsonl");
  assert.equal(data.task.length, TASK_CAP);
  assert.equal(data.status, "completed");
  assert.equal(data.label, "Fix parser");
  assert.match(data.report ?? "", /^report for x+/);
});

test("persistSession false keeps executors in memory: no transcript line, an entry without a file", async (t) => {
  const { harness, delegate, fake } = await orchestrator(t, { orchestrator: { executor: { persistSession: false } } });
  await harness.emit("session_start", { reason: "startup" });
  const result = await delegate({ task: "do it" });
  assert.equal(fake.requests[0]!.persistSession, false);
  assert.doesNotMatch(result.content[0].text, /transcript:/);
  const data = harness.entries.find((item) => item.customType === RECORD_ENTRY_TYPE)!.data as ExecutorRecordEntry;
  assert.equal(data.sessionFile, undefined);
  assert.equal(data.sessionId, "sess-1", "the entry still names the conversation, so its outcome survives");
});

test("a board task needs completed prerequisites and one live executor, including while queued", async (t) => {
  const { harness, manage, delegate, fake } = await orchestrator(t, { orchestrator: { executor: { maxParallel: 1 } } });
  await harness.emit("session_start", { reason: "startup" });
  await manage({ action: "task_create", title: "Design API" });
  await manage({ action: "task_create", title: "Implement", dependsOn: ["T1"] });
  const unknown = await delegate({ task: "typo", taskId: "T3" });
  assert.equal(unknown.isError, true);
  assert.match(unknown.content[0].text, /Unknown task .*T3/);
  const blocked = await delegate({ task: "early", taskId: "T2", background: true });
  assert.equal(blocked.isError, true);
  assert.match(blocked.content[0].text, /T2.*blocked.*T1/);
  assert.equal(fake.requests.length, 0);

  await delegate({ task: "design", taskId: "T1", mode: "readonly" });
  const first = delegate({ task: "hold the slot" });
  const next = delegate({ task: "implement", taskId: " T2 " });
  const duplicate = await delegate({ task: "duplicate", taskId: "T2" });
  assert.equal(duplicate.isError, true);
  assert.match(duplicate.content[0].text, /T2.*executor #/i);
  await Promise.all([first, next]);
  assert.equal(fake.requests.length, 3);
  const listed = await manage({ action: "task_list" });
  assert.match(listed.content[0].text, /Implement \(completed\)/);
  await harness.emit("session_shutdown");
});

test("a task's files serialize competing edits and reach the prompt, with an explicit per-run override", async (t) => {
  const { harness, manage, delegate, fake } = await orchestrator(t);
  await harness.emit("session_start", { reason: "startup" });
  await manage({ action: "task_create", title: "Edit parser", files: ["src/parser/"] });
  const first = delegate({ task: "patch", taskId: "T1" });
  const second = delegate({ task: "same path", files: ["/offline/src/parser/main.ts"] });
  const third = delegate({ task: "other path", files: ["src/lexer"] });
  await Promise.all([first, second, third]);
  const prompts = fake.requests.map((r) => r.systemPrompt);
  assert.match(prompts[0]!, /Declared write scope.*src\/parser\//);
  assert.match(prompts[1]!, /Declared write scope.*src\/lexer/);
  assert.match(prompts[2]!, /Declared write scope.*parser\/main.ts/);
  await delegate({ task: "follow-up", taskId: "T1", files: ["tests/"] });
  assert.match(fake.requests.at(-1)!.systemPrompt, /Declared write scope.*tests\//);
  await delegate({ task: "review", taskId: "T1", mode: "readonly" });
  assert.doesNotMatch(fake.requests.at(-1)!.systemPrompt, /Declared write scope/);
  await harness.emit("session_shutdown");
});

test("a queued task rechecks prerequisites before starting and frees its slot on refusal", async (t) => {
  const { harness, manage, delegate, fake } = await orchestrator(t, { orchestrator: { executor: { maxParallel: 1 } } });
  await harness.emit("session_start", { reason: "startup" });
  await manage({ action: "task_create", title: "Design" });
  await manage({ action: "task_update", taskId: "T1", status: "completed" });
  await manage({ action: "task_create", title: "Build", dependsOn: ["T1"] });
  const first = delegate({ task: "hold" });
  const waiting = delegate({ task: "build", taskId: "T2" });
  const listed = await manage({ action: "task_list" });
  assert.doesNotMatch(listed.content[0].text, /Ready to delegate:.*T2/);
  await manage({ action: "task_update", taskId: "T1", status: "pending" });
  await first;
  const refused = await waiting;
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /T2.*blocked.*T1/);
  await delegate({ task: "next" });
  assert.equal(fake.requests.length, 2);
  await harness.emit("session_shutdown");
});

test("a run cancelled while queued leaves no entry", async (t) => {
  const { harness, delegate } = await orchestrator(t, { orchestrator: { executor: { maxParallel: 1 } } });
  await harness.emit("session_start", { reason: "startup" });
  // The first run holds the only slot while the second waits in the queue.
  void delegate({ task: "first", background: true });
  const controller = new AbortController();
  controller.abort();
  const cancelled = await harness.tools.get("delegate_executor").execute("c2", { task: "second" }, controller.signal, undefined, harness.ctx);
  assert.match(cancelled.content[0].text, /cancelled before it started/);
  // Let the background run finish and record itself.
  await new Promise((resolve) => setTimeout(resolve, 50));
  const sessions = harness.entries.filter((item) => item.customType === RECORD_ENTRY_TYPE).map((item) => item.data.task);
  assert.deepEqual(sessions, ["first"]);
});

test("/executors lists this session's executors, then earlier ones, without duplicates", async (t) => {
  const { harness, delegate, opened } = await orchestrator(t);
  harness.entries.push(custom(entry("old-1", 1, { label: "Earlier fix", sessionFile: "/sessions/old-1.jsonl", outcome: "verified" })));
  await harness.emit("session_start", { reason: "startup" });
  await delegate({ label: "Now fix", task: "t" });
  let shown: string[] = [];
  let pick: string | undefined;
  harness.ctx.ui.select = async (_title: string, choices: string[]) => { shown = choices; return pick; };
  harness.ctx.ui.custom = async () => undefined;
  await harness.command("executors");
  assert.equal(shown.length, 2, shown.join("\n"));
  assert.match(shown[0]!, /^This session · Now fix/);
  assert.match(shown[1]!, /^Earlier · Earlier fix — verified · old-1/);

  pick = shown[1];
  await harness.command("executors");
  assert.deepEqual(opened, ["/sessions/old-1.jsonl"]);
});

test("an earlier executor without a transcript shows its outcome and report, not an empty viewer", async (t) => {
  const { harness } = await orchestrator(t);
  harness.entries.push(custom(entry("mem-1", 1, { label: "In memory", outcome: "verified", report: "all good" })));
  await harness.emit("session_start", { reason: "startup" });
  let viewerOpened = false;
  harness.ctx.ui.select = async (_title: string, choices: string[]) => choices[0];
  harness.ctx.ui.custom = async () => { viewerOpened = true; };
  await harness.command("executors");
  assert.equal(viewerOpened, false);
  assert.match(harness.notices.join("\n"), /In memory — verified[\s\S]*not persisted[\s\S]*all good/);
});

test("the viewer of an earlier executor is read-only", () => {
  const registry = new ExecutorRegistry();
  const record = registry.create({ label: "old", task: "t", model: "m", thinking: "off", background: false, maxTurns: 30 });
  record.session = { messages: [{ role: "user", content: "t", timestamp: 0 }], subscribe: () => () => {}, prompt: async () => {}, steer: async () => undefined, abort: async () => {}, dispose() {} } as never;
  // Even a record that claims to be running offers no steer or stop when historical.
  registry.update(record, { phase: "running", historical: true });
  let closed = false;
  const viewer = new ExecutorViewer({ requestRender() {}, terminal: { rows: 30 } } as never, registry, record, paint, undefined, "/", () => { closed = true; });
  const footer = viewer.render(90).join("\n");
  assert.doesNotMatch(footer, /enter steer|x stop/);
  assert.match(footer, /ctrl\+o expand/);
  assert.match(footer, /earlier session, read-only/);
  viewer.handleInput(ENTER);
  assert.doesNotMatch(viewer.render(90).join("\n"), /steer ›/);
  viewer.handleInput("x");
  viewer.handleInput("x");
  assert.equal(record.controller.signal.aborted, false);
  viewer.handleInput(ESC);
  assert.equal(closed, true);
});

test("finished records are evicted after ten minutes once recorded; active ones never", () => {
  const registry = new ExecutorRegistry();
  const spec = { task: "t", model: "m", thinking: "off", background: false, maxTurns: 30 };
  const done = registry.create({ label: "done", ...spec });
  const unrecorded = registry.create({ label: "unrecorded", ...spec });
  const running = registry.create({ label: "running", ...spec });
  done.sessionId = "a"; unrecorded.sessionId = "b"; running.sessionId = "c";
  registry.update(done, { phase: "done", recorded: true });
  registry.update(unrecorded, { phase: "done" });
  registry.update(running, { phase: "running", recorded: true });
  const later = Date.now() + 11 * 60_000;
  assert.deepEqual(registry.evictFinished(10 * 60_000, Date.now()), [], "too young");
  assert.deepEqual(registry.evictFinished(10 * 60_000, later), [done.id]);
  assert.deepEqual(registry.list().map((record) => record.label), ["unrecorded", "running"]);
});

test("an evicted executor stays in /executors history", async (t) => {
  const { harness, delegate } = await orchestrator(t);
  await harness.emit("session_start", { reason: "startup" });
  await delegate({ label: "Gone live", task: "t" });
  let shown: string[] = [];
  harness.ctx.ui.select = async (_title: string, choices: string[]) => { shown = choices; return undefined; };
  await harness.command("executors");
  assert.match(shown.join("\n"), /This session · Gone live/);
  // A new process: same session entries, empty registry.
  const second = await orchestrator(t);
  second.harness.entries.push(...harness.entries);
  await second.harness.emit("session_start", { reason: "resume" });
  second.harness.ctx.ui.select = async (_title: string, choices: string[]) => { shown = choices; return undefined; };
  await second.harness.command("executors");
  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /^Earlier · Gone live — done, unverified · sess-1/);
});

test("resume continues a saved conversation, appends a new entry, and refuses what it cannot reopen", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-resume-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "abc123.jsonl");
  writeFileSync(file, "");
  const { harness, delegate, fake } = await orchestrator(t);
  harness.entries.push(
    custom(entry("abc123", 1, { label: "Parser", sessionFile: file })),
    custom(entry("mem-9", 2, { label: "Memory only" })),
    custom(entry("gone-7", 3, { label: "Gone", sessionFile: join(dir, "missing.jsonl") })),
  );
  await harness.emit("session_start", { reason: "startup" });

  const resumed = await delegate({ resume: "abc", task: "now add tests" });
  assert.equal(fake.requests.at(-1)!.resumeSessionFile, file);
  assert.match(resumed.content[0].text, /resumed: abc123/);
  const latest = readRecordEntries(harness.entries).find((item) => item.sessionId === "abc123")!;
  assert.match(latest.task, /now add tests/);
  assert.equal(harness.entries.filter((item) => item.customType === RECORD_ENTRY_TYPE && item.data.sessionId === "abc123").length, 2);

  const memory = await delegate({ resume: "mem-9", task: "x" });
  assert.equal(memory.isError, true);
  assert.match(memory.content[0].text, /not persisted/);
  const gone = await delegate({ resume: "gone-7", task: "x" });
  assert.match(gone.content[0].text, /transcript file is gone/);
  const unknown = await delegate({ resume: "zzz", task: "x" });
  assert.match(unknown.content[0].text, /No earlier executor matches/);
});

test("a saved conversation reads back from its file", async (t) => {
  const { SessionManager } = await import("@earendil-works/pi-coding-agent");
  const dir = mkdtempSync(join(tmpdir(), "pi-saved-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const manager = SessionManager.create(dir, dir);
  manager.appendMessage({ role: "user", content: "write a.txt", timestamp: 0 } as never);
  manager.appendMessage(reply("wrote a.txt") as never);
  const file = manager.getSessionFile()!;
  const saved = savedConversation(file);
  assert.equal(saved.sessionId, manager.getSessionId());
  assert.deepEqual(saved.messages.map((message) => message.role), ["user", "assistant"]);
  await assert.rejects(saved.prompt("more"), /read-only/);
});
