import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { readSettings } from "../extensions/oppi/settings.ts";
import { createTools } from "../extensions/oppi/tools.ts";

function workspace(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "oppi-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settings = readSettings({
    OPPI_BASH_TIMEOUT: "5",
    OPPI_MAX_OUTPUT_CHARS: "500",
    OPPI_OUTPUT_DIR: join(dir, "out"),
  });
  return { dir, settings, ...createTools(settings) };
}

const ctxFor = (dir: string) => ({ cwd: dir }) as any;
const text = (result: { content: Array<{ type: string; text?: string }> }) => result.content[0].text ?? "";

test("bash runs in the call's cwd and returns both streams", async (t) => {
  const { dir, bash } = workspace(t);
  const result = await bash.execute("call", { command: "pwd; echo out; echo err >&2" }, undefined, undefined, ctxFor(dir));

  assert.equal(result.isError, false);
  assert.ok(text(result).includes(dir), text(result));
  assert.match(text(result), /out/);
  assert.match(text(result), /err/);

  const structured = (result as any).structuredContent;
  assert.equal(structured.exit_code, 0);
  assert.equal(structured.truncated, false);
  assert.ok(structured.output.includes(dir));
  assert.ok(structured.wall_time_seconds >= 0);
});

test("bash reports a failing exit code and marks the result an error", async (t) => {
  const { dir, bash } = workspace(t);
  const result = await bash.execute("call", { command: "exit 3" }, undefined, undefined, ctxFor(dir));

  assert.equal(result.isError, true);
  assert.match(text(result), /\[exit code 3\]/);
});

test("bash stops the foreground at the call's timeout", async (t) => {
  const { dir, bash } = workspace(t);
  const started = Date.now();
  const result = await bash.execute("call", { command: "sleep 30", timeout: 0.4 }, undefined, undefined, ctxFor(dir));

  assert.equal(result.isError, true);
  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started}ms`);
  assert.match(text(result), /\[timed out after 0\.4s:/);
  assert.equal(result.details.timedOut, true);
});

test("bash stops at once when the call is already aborted", async (t) => {
  const { dir, bash } = workspace(t);
  const controller = new AbortController();
  controller.abort();

  const result = await bash.execute("call", { command: "sleep 30" }, controller.signal, undefined, ctxFor(dir));

  assert.equal(result.isError, true);
  assert.match(text(result), /\[command aborted\]/);
});

test("bash keeps both ends and saves the full output", async (t) => {
  const { dir, bash } = workspace(t);
  const result = await bash.execute("call", { command: "seq 1 800" }, undefined, undefined, ctxFor(dir));
  const body = text(result);

  assert.ok(body.startsWith("1\n"), body.slice(0, 20));
  assert.ok(body.endsWith("800"), body.slice(-20));
  assert.match(body, /bytes omitted \(lines \d+-\d+ of 800\)\. Full output \(800 lines\): .*run-\d+-\d+\.full\.log/);
  assert.equal(result.details.fullOutputPath !== undefined, true);
  assert.equal(readFileSync(result.details.fullOutputPath!, "utf8").trimEnd().split("\n").length, 800);
  assert.equal((result as any).structuredContent.full_output_path, result.details.fullOutputPath);
});

test("bash truncates a medium output in memory with exact line numbers", async (t) => {
  const settings = readSettings({ OPPI_MAX_OUTPUT_CHARS: "300", OPPI_OUTPUT_DIR: join(mkdtempSync(join(tmpdir(), "oppi-tools-")), "out") });
  const { bash } = createTools(settings);
  const dir = mkdtempSync(join(tmpdir(), "oppi-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const result = await bash.execute("call", { command: "seq 1 200" }, undefined, undefined, ctxFor(dir));
  const body = text(result);

  assert.ok(body.startsWith("1\n"), body.slice(0, 20));
  assert.ok(body.endsWith("200"), body.slice(-20));
  assert.match(body, /chars omitted \(lines \d+-\d+ of 200\)\. Full output \(200 lines\)/);
});

test("bash collapses carriage-return progress frames", async (t) => {
  const { dir, bash } = workspace(t);
  const result = await bash.execute("call", { command: "printf 'one\\rtwo\\rthree\\n'" }, undefined, undefined, ctxFor(dir));

  assert.equal(text(result).trim(), "three");
});

test("bash returns while a background job keeps running", async (t) => {
  const { dir, bash } = workspace(t);
  const started = Date.now();
  const result = await bash.execute(
    "call",
    { command: "node -e 'setInterval(() => {}, 1000)' & echo started $!" },
    undefined,
    undefined,
    ctxFor(dir),
  );

  assert.ok(Date.now() - started < 5_000, `took ${Date.now() - started}ms`);
  const pid = Number(/started (\d+)/.exec(text(result))?.[1]);
  assert.ok(pid > 0, text(result));
  assert.doesNotThrow(() => process.kill(pid, "SIGKILL"));
});

test("bash keeps a background job across a timeout where signal masks are readable", async (t) => {
  if (!existsSync("/proc/self/stat")) {
    t.skip("only Linux exposes the inherited SIGINT mask");
    return;
  }
  const { dir, bash } = workspace(t);
  const result = await bash.execute(
    "call",
    { command: "node -e 'setInterval(() => {}, 1000)' & echo $! > pid; sleep 30", timeout: 0.5 },
    undefined,
    undefined,
    ctxFor(dir),
  );
  const pid = Number(readFileSync(join(dir, "pid"), "utf8").trim());

  assert.equal(result.details.timedOut, true);
  assert.ok(pid > 0);
  assert.doesNotThrow(() => process.kill(pid, "SIGKILL"), "the background job should have survived");
});

test("bash passes this session's environment, not a parent's", async (t) => {
  const { dir, bash } = workspace(t);
  const saved = Object.fromEntries(
    ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"].map((name) => [name, process.env[name]]),
  );
  t.after(() => {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });
  for (const name of Object.keys(saved)) process.env[name] = "parent";

  const script = "node -e 'console.log(JSON.stringify({id: process.env.PI_SESSION_ID ?? null, file: process.env.PI_SESSION_FILE ?? null, provider: process.env.PI_PROVIDER ?? null, model: process.env.PI_MODEL ?? null, thinking: process.env.PI_REASONING_LEVEL ?? null}))'";
  const ctx = {
    cwd: dir,
    sessionManager: { getSessionId: () => "session-1", getSessionFile: () => "/tmp/session-1.jsonl" },
    model: { provider: "provider-1", id: "model-1" },
    thinkingLevel: "high",
  } as any;

  const result = await bash.execute("call", { command: script }, undefined, undefined, ctx);
  assert.deepEqual(JSON.parse(text(result).trim()), {
    id: "session-1",
    file: "/tmp/session-1.jsonl",
    provider: "provider-1",
    model: "model-1",
    thinking: "high",
  });

  const pathResult = await bash.execute(
    "call",
    {
      command: `node -e 'const { delimiter } = require("node:path"); process.stdout.write(String(process.env.PATH.split(delimiter).includes(process.argv[1])))' ${JSON.stringify(join(getAgentDir(), "bin"))}`,
    },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(text(pathResult).trim(), "true");
});

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

test("read names the image it returns", async (t) => {
  const { dir, read } = workspace(t);
  const file = join(dir, "chart.png");
  writeFileSync(file, PNG);

  const result = await read.execute("call", { path: file }, undefined, undefined, ctxFor(dir));
  assert.ok(text(result).startsWith(`Image ${file} [image/png]`), text(result));
});

test("edit returns the changed lines instead of a bare success", async (t) => {
  const { dir, edit } = workspace(t);
  const file = join(dir, "a.txt");
  writeFileSync(file, "a\nb\n");

  const result = await edit.execute("call", { path: file, edits: [{ oldText: "b", newText: "c" }] }, undefined, undefined, ctxFor(dir));
  const body = text(result);

  assert.match(body, /\(1 replacement\)\. Changed lines \(- old, \+ new\):/);
  assert.match(body, /^-2 b$/m);
  assert.match(body, /^\+2 c$/m);
  assert.equal(readFileSync(file, "utf8"), "a\nc\n");
});

test("write says what it wrote", async (t) => {
  const { dir, write } = workspace(t);
  const file = join(dir, "b.txt");

  const result = await write.execute("call", { path: file, content: "x\ny\n" }, undefined, undefined, ctxFor(dir));

  assert.equal(text(result), `Wrote ${file} (2 lines, 4 bytes).`);
  assert.equal(readFileSync(file, "utf8"), "x\ny\n");
});
