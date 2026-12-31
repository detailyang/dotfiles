import assert from "node:assert/strict";
import test from "node:test";

import { readSettings } from "../extensions/oppi/settings.ts";
import { createTools } from "../extensions/oppi/tools.ts";

const tools = createTools(readSettings({}));

test("bash accepts the aliases models from other harnesses send", () => {
  assert.deepEqual(tools.bash.prepareArguments!({ cmd: "ls", timeoutSeconds: "5" }), { command: "ls", timeout: 5 });
  assert.deepEqual(tools.bash.prepareArguments!({ script: "pwd" }), { command: "pwd" });
});

test("read accepts path and range aliases", () => {
  assert.deepEqual(tools.read.prepareArguments!({ file_path: "/tmp/a", start_line: 3, max_lines: 10 }), {
    path: "/tmp/a",
    offset: 3,
    limit: 10,
  });
});

test("edit accepts per-edit aliases", () => {
  assert.deepEqual(tools.edit.prepareArguments!({ file_path: "a.ts", edits: [{ old_string: "x", new_string: "y" }] }), {
    path: "a.ts",
    edits: [{ oldText: "x", newText: "y" }],
  });
});

test("write accepts content aliases", () => {
  assert.deepEqual(tools.write.prepareArguments!({ filename: "a.ts", contents: "hi" }), { path: "a.ts", content: "hi" });
});

test("a missing argument lists every parameter the tool takes", () => {
  assert.throws(
    () => tools.bash.prepareArguments!({ timeout: 5, foo: "bar" }),
    /bash: missing required argument "command"\. Unknown argument "foo"\. bash takes: command \(string, required\), timeout \(seconds, optional\)\./,
  );
});

test("arguments that are not an object pass through to the validator", () => {
  assert.equal(tools.read.prepareArguments!(null), null);
});

test("tool descriptions state the configured limits", () => {
  const configured = createTools(readSettings({ OPPI_BASH_TIMEOUT: "42", OPPI_MAX_OUTPUT_CHARS: "900" }));
  assert.match(configured.bash.description, /Stopped after 42s/);
  assert.match(configured.bash.description, /over 900 chars/);
});

test("settings fall back on unusable values", () => {
  const defaults = readSettings({});
  assert.equal(defaults.bashTimeoutSeconds, 300);
  assert.equal(defaults.maxOutputChars, 12_000);
  assert.equal(defaults.tools, true);
  assert.equal(defaults.prompt, "off");

  const odd = readSettings({ OPPI_BASH_TIMEOUT: "0", OPPI_MAX_OUTPUT_CHARS: "nope", OPPI_PROMPT: "append", OPPI_TOOLS: "off" });
  assert.equal(odd.bashTimeoutSeconds, 300);
  assert.equal(odd.maxOutputChars, 12_000);
  assert.equal(odd.prompt, "append");
  assert.equal(odd.tools, false);
});
