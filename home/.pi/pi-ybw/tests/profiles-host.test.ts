/**
 * Host contract (design Phase 0): run the real `pi` CLI from this package's
 * dependencies, offline, against the scripted provider. Each case checks what
 * the model is actually sent, not what the extension intends.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildArgs } from "../profiles/launcher.mjs";
import { installPrompts } from "./helpers/profile-prompts.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const PROVIDER = join(ROOT, "tests/helpers/scripted-provider.ts");
const ADVISOR = join(ROOT, "profiles/advisor.ts");
const ORCHESTRATOR = join(ROOT, "profiles/orchestrator.ts");

type Request = {
  model: string; tools: string[]; sections: string[]; reasoning: string | null; last: string; roles: string[];
  system: string; sectionText: Record<string, string>; descriptions: Record<string, string>;
};

function fixture(t: { after(fn: () => void): void }, config: unknown = {
  advisor: { model: "scripted/strong", thinking: "high" },
  orchestrator: { executor: { model: "scripted/cheap" } },
  verification: { commands: { ok: [process.execPath, "-e", "0"], bad: [process.execPath, "-e", "process.exit(2)"] } },
}, extra: { files?: Record<string, string>; trust?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-profiles-host-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const agentDir = join(root, "agent");
  const cwd = join(root, "work");
  mkdirSync(agentDir);
  mkdirSync(cwd);
  installPrompts(agentDir);
  writeFileSync(join(agentDir, "profiles", "config.json"), JSON.stringify(config));
  for (const [name, content] of Object.entries(extra.files ?? {})) writeFileSync(join(cwd, name), content);
  if (extra.trust) writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [realpathSync(cwd)]: true }));
  const log = join(root, "requests.jsonl");
  const run = (args: string[], env: Record<string, string> = {}) => {
    const result = spawnSync(process.execPath, [CLI, "--offline", "-e", PROVIDER, "--model", "scripted/main", ...args], {
      cwd, encoding: "utf8", timeout: 60_000,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_SCRIPTED_LOG: log, PI_SCRIPTED_FILE: "made.txt", ...env },
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    const requests: Request[] = existsSync(log)
      ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
    rmSync(log, { force: true });
    return { stdout: result.stdout.trim(), requests };
  };
  return { root, agentDir, cwd, run };
}

test("plain pi is untouched: no profile tools, sections, or session marker (C1)", (t) => {
  const f = fixture(t);
  const { requests } = f.run(["--no-session", "-p", "hi"]);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.tools, ["read", "bash", "edit", "write"]);
  assert.ok(!requests[0]!.sections.some((name) => name.startsWith("pi_")));
});

test("pi-advisor keeps the native tools and adds ask_advisor plus its rules (C2, C5)", (t) => {
  const f = fixture(t);
  const { requests } = f.run(["-e", ADVISOR, "--no-session", "-p", "hi"]);
  assert.deepEqual(requests[0]!.tools, ["read", "bash", "edit", "write", "ask_advisor"]);
  assert.ok(requests[0]!.sections.includes("pi_advisor_profile"));
});

test("ask_advisor consults the configured model through the host registry, with session context (C3)", (t) => {
  const f = fixture(t);
  const { stdout, requests } = f.run(["-e", ADVISOR, "--no-session", "-p", "fix the bug"], {
    PI_SCRIPTED_TOOL: "ask_advisor", PI_SCRIPTED_ARGS: JSON.stringify({ question: "which fix?", context: "TypeError at a.ts:3" }),
  });
  const advisor = requests.find((request) => request.model === "strong")!;
  assert.deepEqual(advisor.tools, []);
  assert.equal(advisor.reasoning, "high");
  assert.match(advisor.last, /### User\nfix the bug/);
  assert.match(advisor.last, /TypeError at a\.ts:3/);
  assert.match(stdout, /advice:which fix\?/);
  // The main session model is never switched.
  assert.deepEqual(requests.map((request) => request.model), ["main", "strong", "main"]);
});

test("the advisor refuses when it is the session model, without spending a call", (t) => {
  const f = fixture(t, { advisor: { model: "scripted/main" } });
  const { stdout, requests } = f.run(["-e", ADVISOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "ask_advisor", PI_SCRIPTED_ARGS: JSON.stringify({ question: "q" }),
  });
  assert.match(stdout, /already running/);
  assert.deepEqual(requests.map((request) => request.model), ["main", "main"]);
});

test("pi-orchestrator hides write tools from the coordinator and blocks them if called (C6)", (t) => {
  const f = fixture(t);
  const listed = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"]);
  assert.deepEqual(listed.requests[0]!.tools, ["read", "manage_executors", "delegate_executor", "grep", "find", "ls", "codemode"]);
  assert.ok(listed.requests[0]!.sections.includes("pi_orchestrator_profile"));

  const blocked = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "bash", PI_SCRIPTED_ARGS: JSON.stringify({ command: "touch pwned" }),
  });
  assert.doesNotMatch(blocked.stdout, /main saw: $/);
  assert.equal(existsSync(join(f.cwd, "pwned")), false);
});

test("delegate_executor runs an isolated executor outside Git and verifies with trusted argv checks (C4)", (t) => {
  const f = fixture(t);
  const { stdout, requests } = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "delegate_executor", PI_SCRIPTED_ARGS: JSON.stringify({ task: "create made.txt", verify: ["ok", "bad", "typo"] }),
  });
  assert.equal(readFileSync(join(f.cwd, "made.txt"), "utf8"), "made by executor\n");
  const executor = requests.filter((request) => request.model === "cheap");
  assert.equal(executor.length, 3);
  assert.deepEqual(executor[0]!.tools, ["read", "bash", "edit", "write"]);
  assert.deepEqual(executor[0]!.roles, ["system", "user"]);
  assert.match(executor[0]!.last, /^create made\.txt$/);
  assert.match(stdout, /Status: failed; verification: failed/);
  assert.match(stdout, /Files written by edit\/write: made\.txt/);
  assert.match(stdout, /used the shell/);
  assert.match(stdout, /Check ok .*passed/);
  assert.match(stdout, /Check bad .*FAILED/);
  assert.match(stdout, /Unknown check id "typo"/);
  // An unknown id must say what this workspace allows and where to add checks.
  assert.match(stdout, /This workspace allows: ok, bad/);
  assert.match(stdout, /pi-profiles\.json/);
});

test("a resumed coordinator uses the task's write scope for the executor and reports writes outside it", (t) => {
  const f = fixture(t);
  const args = ["-e", ORCHESTRATOR, "--session-dir", join(f.root, "sessions")];
  f.run([...args, "-p", "plan"], {
    PI_SCRIPTED_TOOL: "manage_executors",
    PI_SCRIPTED_ARGS: JSON.stringify({ action: "task_create", title: "Edit source", files: ["src/"] }),
  });
  const { stdout, requests } = f.run([...args, "-c", "-p", "apply"], {
    PI_SCRIPTED_PROMPT: "apply", PI_SCRIPTED_TOOL: "delegate_executor",
    PI_SCRIPTED_ARGS: JSON.stringify({ task: "create made.txt", taskId: "T1", verify: [] }),
  });
  const executor = requests.find((request) => request.model === "cheap")!;
  assert.match(executor.system + Object.values(executor.sectionText).join("\n"), /Declared write scope.*src\//);
  assert.match(stdout, /outside declared files scope: made\.txt/);
});

test("delegate_executor calls in one message run in parallel and share one check run after both finish", (t) => {
  const counter = "checks.log";
  const f = fixture(t, {
    orchestrator: { executor: { model: "scripted/cheap" } },
    verification: { commands: { ok: [process.execPath, "-e", `require("fs").appendFileSync(${JSON.stringify(counter)}, "x")`] } },
  });
  const delegate = (label: string) => ({ tool: "delegate_executor", args: { label, task: `create made.txt (${label})` } });
  const { stdout, requests } = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_CALLS: JSON.stringify([delegate("one"), delegate("two")]),
  });
  const executorStarts = requests.filter((request) => request.model === "cheap" && request.roles.length === 2);
  assert.equal(executorStarts.length, 2);
  // Both executors started before either finished: their first requests precede any final report.
  const cheap = requests.filter((request) => request.model === "cheap").map((request) => request.roles.length);
  assert.deepEqual(cheap.slice(0, 2), [2, 2]);
  // The check ran once, after both executors, and both results reuse it.
  assert.equal(readFileSync(join(f.cwd, counter), "utf8"), "x");
  assert.equal(stdout.match(/Check ok .*passed/g)?.length, 2);
  assert.equal(stdout.match(/Ran alongside 1 other executor/g)?.length, 2);
  assert.match(stdout, /A concurrent executor also wrote .*made\.txt/);
});

test("a background delegation returns at once and its result reaches the coordinator in a later turn", (t) => {
  const f = fixture(t);
  const { stdout, requests } = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "delegate_executor",
    PI_SCRIPTED_ARGS: JSON.stringify({ label: "bg job", task: "create made.txt", verify: ["ok"], background: true }),
  });
  assert.equal(readFileSync(join(f.cwd, "made.txt"), "utf8"), "made by executor\n");
  const main = requests.filter((request) => request.model === "main");
  // Call, react to "started in the background", then react to the delivered result.
  assert.equal(main.length, 3);
  assert.match(main[1]!.last, /started in the background/);
  assert.match(main[2]!.last, /Background executor #1 \(bg job\) finished/);
  assert.match(main[2]!.last, /Check ok .*passed/);
  assert.match(stdout, /main saw:/);
});

test("a trusted project needs no verification config: its own test script is detected (zero config)", (t) => {
  const f = fixture(t, { orchestrator: { executor: { model: "scripted/cheap" } } }, {
    trust: true,
    files: { "package.json": JSON.stringify({ scripts: { test: `${process.execPath} -e "process.exit(0)"` } }) },
  });
  const { stdout } = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    // No verify list at all: the detected checks must run on their own.
    PI_SCRIPTED_TOOL: "delegate_executor", PI_SCRIPTED_ARGS: JSON.stringify({ task: "create made.txt" }),
  });
  assert.match(stdout, /Check test \(npm run test\): passed/);
  assert.match(stdout, /verification: verified/);
});

test("profiles record a session marker and usage reaches the session (C9, Pi 1.7 path)", (t) => {
  const f = fixture(t);
  const sessions = join(f.root, "sessions");
  f.run(["-e", ADVISOR, "--session-dir", sessions, "-p", "hi"], {
    PI_SCRIPTED_TOOL: "ask_advisor", PI_SCRIPTED_ARGS: JSON.stringify({ question: "q" }),
  });
  const [file] = readdirSync(sessions);
  const entries = readFileSync(join(sessions, file!), "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.ok(entries.some((entry) => entry.type === "custom" && entry.customType === "pi-profile" && entry.data.profile === "advisor"));
  const usageEntries = entries.filter((entry) => entry.type === "usage");
  const toolResult = entries.find((entry) => entry.message?.role === "toolResult")?.message;
  // Exactly one path carries the advisor's usage: appendUsage (1.8+) or the tool result (1.7).
  assert.equal(usageEntries.length + (toolResult?.usage ? 1 : 0), 1);
});

test("an executor's conversation is saved, recorded, and resumable from a later process", (t) => {
  const f = fixture(t);
  const sessions = join(f.root, "sessions");
  const first = f.run(["-e", ORCHESTRATOR, "--session-dir", sessions, "-p", "hi"], {
    PI_SCRIPTED_TOOL: "delegate_executor", PI_SCRIPTED_ARGS: JSON.stringify({ label: "Make file", task: "create made.txt" }),
  });
  const file = /transcript: (\S+)/.exec(first.stdout)?.[1];
  const handle = /resume handle: (\S+)/.exec(first.stdout)?.[1];
  assert.ok(file && handle, first.stdout);
  const saved = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(saved[0].type, "session");
  assert.match(saved[0].parentSession, /sessions\//, "the executor nests under the coordinator's session");
  assert.ok(saved.some((entry) => entry.message?.role === "toolResult"), "the executor's tool calls are in its file");
  const coordinator = readdirSync(sessions).map((name) => join(sessions, name)).find((path) => path !== file)!;
  const records = readFileSync(coordinator, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "custom" && entry.customType === "pi-orchestrator:record");
  assert.equal(records.length, 1);
  assert.equal(records[0].data.sessionId, handle);
  assert.equal(records[0].data.sessionFile, file);

  // A new process continues the coordinator session and resumes the executor from its entry.
  const second = f.run(["-e", ORCHESTRATOR, "--session-dir", sessions, "-c", "-p", "again"], {
    PI_SCRIPTED_PROMPT: "again", PI_SCRIPTED_TOOL: "delegate_executor", PI_SCRIPTED_ARGS: JSON.stringify({ resume: handle!.slice(0, 12), task: "now verify it" }),
  });
  assert.match(second.stdout, new RegExp(`resumed: ${handle}`));
  const executor = second.requests.filter((request) => request.model === "cheap");
  assert.ok(executor[0]!.roles.length > 2, "the resumed executor sees its earlier conversation");
  assert.match(executor[0]!.last, /now verify it/);
});

test("edited agent.md files reach the model: executor body, coordinator section, tool descriptions", (t) => {
  const f = fixture(t);
  // Edit the agent dir's files, as a user edits ~/.pi/agent/profiles.
  for (const [role, content] of Object.entries({
    executor: "---\ndescription: EDITED delegate description.\nsnippet: EDITED snippet.\n---\nEDITED executor body for {{model}}.\n",
    orchestrator: "---\nname: orchestrator\n---\nEDITED coordinator section; checks: {{checks}}.\n",
    advisor: "---\ndescription: EDITED advisor description, {{maxCallsPerTurn}} per turn.\nsection: EDITED advisor section.\n---\nEDITED advisor body.\n",
  })) writeFileSync(join(f.agentDir, "profiles", role, "agent.md"), content);
  const orchestrated = f.run(["-e", ORCHESTRATOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "delegate_executor", PI_SCRIPTED_ARGS: JSON.stringify({ task: "create made.txt", verify: ["ok"] }),
  });
  const coordinator = orchestrated.requests.find((request) => request.model === "main")!;
  assert.match(coordinator.sectionText.pi_orchestrator_profile!, /^<pi_orchestrator_profile>\nEDITED coordinator section; checks: ok, bad\.\n<\//);
  assert.equal(coordinator.descriptions.delegate_executor,
    "EDITED delegate description.\n\nCodemode: `tools.delegate_executor(args)` resolves to a string.");
  const executor = orchestrated.requests.find((request) => request.model === "cheap")!;
  // Pi sends a custom system prompt as the `preamble` section.
  const executorPrompt = executor.system + Object.values(executor.sectionText).join("\n");
  assert.match(executorPrompt, /EDITED executor body for scripted\/cheap\./);
  assert.doesNotMatch(executorPrompt, /You are an executor working for a coordinator/);

  const advised = f.run(["-e", ADVISOR, "--no-session", "-p", "hi"], {
    PI_SCRIPTED_TOOL: "ask_advisor", PI_SCRIPTED_ARGS: JSON.stringify({ question: "q" }),
  });
  const main = advised.requests.find((request) => request.model === "main")!;
  assert.match(main.sectionText.pi_advisor_profile!, /^<pi_advisor_profile>\nEDITED advisor section\.\n<\//);
  assert.equal(main.descriptions.ask_advisor, "EDITED advisor description, 3 per turn.");
  const advisor = advised.requests.find((request) => request.model === "strong")!;
  const advisorPrompt = advisor.system + Object.values(advisor.sectionText).join("\n");
  assert.match(advisorPrompt, /EDITED advisor body\./);
  assert.doesNotMatch(advisorPrompt, /You are the advisor to a coding agent/);
});

test("the launcher argv works with the real CLI parser for each mode (C2, C7)", (t) => {
  const f = fixture(t, { orchestrator: { coordinator: { defaultModel: "scripted/main" } } });
  const args = buildArgs("orchestrator", ["--mode", "json", "-p", "hi"], { dir: f.agentDir })
    .filter((arg, index, all) => !(arg === "--model" || all[index - 1] === "--model"));
  const result = spawnSync(process.execPath, [CLI, "--offline", "-e", PROVIDER, "--model", "scripted/main", ...args], {
    cwd: f.cwd, encoding: "utf8", timeout: 60_000, env: { ...process.env, PI_CODING_AGENT_DIR: f.agentDir },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /"type":"agent_end"/);
  assert.ok(readdirSync(join(f.agentDir, "sessions-orchestrator")).length > 0);
});
