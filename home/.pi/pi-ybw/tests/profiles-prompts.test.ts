/**
 * Profile prompts live in `~/.pi/agent/profiles/<role>/agent.md`: the loader, its
 * warnings, hot reload, and the refusal when a role's body is missing.
 */
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import advisorProfile from "../profiles/advisor.ts";
import orchestratorProfile, { DELEGATE, ORCHESTRATOR_SECTION } from "../profiles/orchestrator.ts";
import { ADVISOR_SECTION, ASK_ADVISOR } from "../profiles/advisor.ts";
import { PromptStore, substitute, unknownVars } from "../profiles/core/prompts.ts";
import { installPrompts, SOURCE_PROFILES_DIR } from "./helpers/profile-prompts.ts";
import type { SessionFactory } from "../profiles/core/executor-runtime.ts";
import { createExtensionHarness } from "./helpers/extension.ts";

/** A scratch copy of the shipped agent files, so tests can edit them. */
function promptsCopy(t: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-profile-prompts-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(SOURCE_PROFILES_DIR, dir, { recursive: true });
  return dir;
}

/** Write a file and move its mtime forward, as an editor save would. */
function edit(path: string, content: string): void {
  const before = statSync(path).mtimeMs;
  writeFileSync(path, content);
  const later = new Date(before + 2_000);
  utimesSync(path, later, later);
}

function configDir(t: { after(fn: () => void): void }, config: unknown = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-prompts-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "profiles"), { recursive: true });
  writeFileSync(join(dir, "profiles", "config.json"), JSON.stringify(config));
  return dir;
}

test("the shipped files hold every prompt: bodies, descriptions, snippets, wrap-up, section", () => {
  const store = new PromptStore(SOURCE_PROFILES_DIR);
  assert.deepEqual(store.problems(["orchestrator", "executor", "advisor"]), []);
  const executor = store.load("executor");
  assert.match(executor.body, /^You are an executor working for a coordinator\./);
  assert.match(executor.frontmatter.description!, /^Hand one implementation or research task to an isolated executor/);
  assert.match(executor.frontmatter.description!, /arrives later as a message\.$/);
  assert.equal(executor.frontmatter.snippet, "Delegate an implementation step to an isolated executor and verify it with trusted checks.");
  assert.match(executor.frontmatter.wrapUp!, /^You have reached your turn limit\./);
  const orchestrator = store.load("orchestrator", { checks: "ok, bad", maxParallel: 4 });
  assert.equal(orchestrator.frontmatter.name, "orchestrator");
  assert.match(orchestrator.body, /Available ids: ok, bad\./);
  assert.match(orchestrator.body, /up to 4 at once/);
  const advisor = store.load("advisor", { maxCallsPerTurn: 3 });
  assert.match(advisor.body, /^You are the advisor to a coding agent\./);
  assert.match(advisor.frontmatter.description!, /Limited to 3 calls per user turn\.$/);
  assert.match(advisor.frontmatter.section!, /^You can consult a stronger advisor model with ask_advisor\./);
  assert.equal(advisor.frontmatter.section!.split("\n").length, 4);
});

test("variables are replaced literally; unknown ones stay as written and are reported", (t) => {
  assert.equal(substitute("{{model}} in {{ workspace }}", { model: "p/m", workspace: "/w" }), "p/m in /w");
  assert.equal(substitute("{{model}} {{nope}}", {}), "{{model}} {{nope}}", "a variable without a value stays too");
  assert.equal(substitute("{{maxParallel}}", { maxParallel: 0 }), "0");
  assert.deepEqual(unknownVars("{{checks}} {{nope}} {{nope}} {{other}}"), ["nope", "other"]);

  const dir = promptsCopy(t);
  edit(join(dir, "executor/agent.md"), "---\nsnippet: do {{thing}}\n---\nWork in {{workspace}} with {{model}}; {{nope}}.\n");
  const store = new PromptStore(dir);
  const prompt = store.load("executor", { workspace: "/w", model: "p/m" });
  assert.equal(prompt.body, "Work in /w with p/m; {{nope}}.");
  assert.equal(prompt.frontmatter.snippet, "do {{thing}}");
  assert.deepEqual(store.problems(["executor"]).filter((p) => /unknown variable/.test(p)).sort(), [
    `${join(dir, "executor/agent.md")}: unknown variable {{nope}} is left as written`,
    `${join(dir, "executor/agent.md")}: unknown variable {{thing}} is left as written`,
  ]);
});

test("bad files are reported with their path: missing, invalid frontmatter, empty body, wrong keys", (t) => {
  const dir = promptsCopy(t);
  rmSync(join(dir, "advisor/agent.md"));
  edit(join(dir, "executor/agent.md"), "---\ndescription: [unclosed\n---\nbody\n");
  edit(join(dir, "orchestrator/agent.md"), "---\nname: orchestrator\nmodel: x\nsnippet: 3\n---\n\n");
  const store = new PromptStore(dir);
  const problems = store.problems(["orchestrator", "executor", "advisor"]).join("\n");
  assert.match(problems, new RegExp(`prompt file missing: ${join(dir, "advisor/agent.md")}`));
  assert.match(problems, new RegExp(`invalid frontmatter: ${join(dir, "executor/agent.md")}`));
  assert.match(problems, /orchestrator\/agent\.md: unknown frontmatter key "model"/);
  assert.match(problems, /orchestrator\/agent\.md: frontmatter "snippet" must be text/);
  assert.match(problems, /prompt file has an empty body: .*orchestrator\/agent\.md/);
  assert.deepEqual(store.require("advisor"), { error: `prompt file missing: ${join(dir, "advisor/agent.md")}` });
});

test("an edited file is read again on the next load; an unchanged one is not", (t) => {
  const dir = promptsCopy(t);
  const path = join(dir, "executor/agent.md");
  const store = new PromptStore(dir);
  const first = store.load("executor");
  assert.equal(store.load("executor").body, first.body);
  edit(path, readFileSync(path, "utf8").replace("You are an executor", "You are a careful executor"));
  assert.match(store.load("executor").body, /^You are a careful executor/);
});

test("each prompt-file problem warns once at session start, not on every session", async (t) => {
  const dir = promptsCopy(t);
  edit(join(dir, "orchestrator/agent.md"), "---\nname: orchestrator\n---\nUse {{bogus}}.\n");
  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir: configDir(t), promptsDir: dir })) as never);
  await harness.emit("session_start", { reason: "startup" });
  await harness.emit("session_start", { reason: "new" });
  const warnings = harness.notices.filter((notice) => /bogus/.test(notice));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0]!, /pi-orchestrator: .*orchestrator\/agent\.md: unknown variable \{\{bogus\}\} is left as written/);

  const event: any = { systemPromptOptions: {} };
  await harness.emit("before_agent_start", event);
  assert.equal(event.systemPromptOptions.sections[ORCHESTRATOR_SECTION], "Use {{bogus}}.");
});

test("a missing executor body makes the executor refuse, naming the file", async (t) => {
  const dir = promptsCopy(t);
  rmSync(join(dir, "executor/agent.md"));
  let created = 0;
  const sessions = (): SessionFactory => ({ async create() { created += 1; throw new Error("unreachable"); } });
  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir: configDir(t), promptsDir: dir, sessions })) as never);
  harness.ctx.modelRegistry.getAll = () => [{ id: "cheap", provider: "scripted", reasoning: false }];
  harness.ctx.model = { id: "cheap", provider: "scripted" };
  await harness.emit("session_start", { reason: "startup" });
  assert.match(harness.notices.join("\n"), new RegExp(`prompt file missing: ${join(dir, "executor/agent.md")}`));
  // Without a description the tool still registers, under its own name.
  assert.equal(harness.tools.get(DELEGATE).description, DELEGATE);
  const result = await harness.tools.get(DELEGATE).execute("c", { task: "t" }, undefined, undefined, harness.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, new RegExp(`did not run: prompt file missing: ${join(dir, "executor/agent.md")}`));
  assert.equal(created, 0);
});

test("a missing advisor body makes ask_advisor refuse; a missing section is simply left out", async (t) => {
  const dir = promptsCopy(t);
  edit(join(dir, "advisor/agent.md"), "---\nname: advisor\n---\n");
  const harness = createExtensionHarness(((pi: any) => advisorProfile(pi, {
    agentDir: configDir(t, { advisor: { model: "scripted/strong" } }), promptsDir: dir,
  })) as never);
  harness.ctx.modelRegistry.getAll = () => [{ id: "strong", provider: "scripted", reasoning: false }];
  harness.ctx.model = { id: "main", provider: "scripted" };
  await harness.emit("session_start", { reason: "startup" });
  const event: any = { systemPromptOptions: { sections: { [ADVISOR_SECTION]: "stale" } } };
  await harness.emit("before_agent_start", event);
  assert.equal(ADVISOR_SECTION in event.systemPromptOptions.sections, false);
  assert.equal(harness.tools.get(ASK_ADVISOR).promptSnippet, undefined);
  const result = await harness.tools.get(ASK_ADVISOR).execute("c", { question: "q" }, undefined, undefined, harness.ctx);
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, new RegExp(`prompt file has an empty body: ${join(dir, "advisor/agent.md")}`));
});

test("edits take effect on the next turn: section, tool description, and executor body", async (t) => {
  const dir = promptsCopy(t);
  const requests: Array<{ systemPrompt: string }> = [];
  const sessions = (): SessionFactory => ({
    async create(request) {
      requests.push(request);
      return { messages: [], subscribe: () => () => {}, prompt: async () => {}, steer: async () => {}, abort: async () => {}, dispose() {} } as never;
    },
  });
  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir: configDir(t), promptsDir: dir, sessions })) as never);
  harness.ctx.modelRegistry.getAll = () => [{ id: "cheap", provider: "scripted", reasoning: false }];
  harness.ctx.model = { id: "cheap", provider: "scripted" };
  await harness.emit("session_start", { reason: "startup" });
  edit(join(dir, "orchestrator/agent.md"), "---\nname: orchestrator\n---\nCoordinate in {{workspace}} with {{model}}.\n");
  edit(join(dir, "executor/agent.md"), "---\ndescription: New description.\nsnippet: New snippet.\n---\nNew executor body for {{model}}.\n");
  const event: any = { systemPromptOptions: {} };
  await harness.emit("before_agent_start", event);
  assert.equal(event.systemPromptOptions.sections[ORCHESTRATOR_SECTION], `Coordinate in ${harness.ctx.cwd} with scripted/cheap.`);
  assert.equal(harness.tools.get(DELEGATE).description, "New description.");
  assert.equal(harness.tools.get(DELEGATE).promptSnippet, "New snippet.");
  assert.equal(event.systemPromptOptions.toolSnippets[DELEGATE], "New snippet.", "this turn's tool list already has it");
  await harness.tools.get(DELEGATE).execute("c", { task: "t" }, undefined, undefined, harness.ctx);
  assert.equal(requests[0]!.systemPrompt, "New executor body for scripted/cheap.");
});

test("prompts are read from the agent dir; /profile names each file and /profile prompts prints them", async (t) => {
  const agentDir = configDir(t);
  const PROFILES_DIR = installPrompts(agentDir);
  const harness = createExtensionHarness(((pi: any) => orchestratorProfile(pi, { agentDir })) as never);
  await harness.emit("session_start", { reason: "startup" });
  await harness.command("profile");
  assert.match(harness.notices.at(-1)!, new RegExp(`Prompt \\(orchestrator\\): ${join(PROFILES_DIR, "orchestrator/agent.md")}`));
  assert.match(harness.notices.at(-1)!, new RegExp(`Prompt \\(executor\\): ${join(PROFILES_DIR, "executor/agent.md")}`));
  await harness.command("profile", "prompts");
  const shown = harness.notices.at(-1)!;
  assert.match(shown, /── orchestrator: .*orchestrator\/agent\.md\n\[body\]\nYou are the coordinator\./);
  assert.match(shown, /up to 4 at once/);
  assert.match(shown, /── executor: [\s\S]*\[wrapUp\]\nYou have reached your turn limit/);
  assert.doesNotMatch(shown, /\{\{/);
});
