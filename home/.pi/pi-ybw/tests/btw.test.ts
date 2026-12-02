import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { registerBtwExtension } from "../extensions/btw/index.ts";

const SESSION_DIR = mkdtempSync(join(tmpdir(), "pi-btw-test-"));
const PARENT_SESSION_FILE = join(SESSION_DIR, "parent.jsonl");
writeFileSync(
  PARENT_SESSION_FILE,
  `${JSON.stringify({
    type: "session",
    version: 3,
    id: "parent",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/workspace/project",
  })}\n`,
);
const MISSING_SESSION_FILE = join(SESSION_DIR, "not-written-yet.jsonl");
const EMPTY_SESSION_FILE = join(SESSION_DIR, "empty.jsonl");
writeFileSync(EMPTY_SESSION_FILE, "");

interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
  killed?: boolean;
}

interface ExecCall {
  command: string;
  args: string[];
  options?: { cwd?: string; timeout?: number };
}

interface HarnessOptions {
  env?: NodeJS.ProcessEnv;
  hasUI?: boolean;
  sessionFile?: string | null;
  selection?: string | null;
  choices?: string[];
  direction?: string | null;
  directions?: string[];
  exec(call: ExecCall): ExecResult | Promise<ExecResult>;
}

function ok(stdout = ""): ExecResult {
  return { stdout, stderr: "", code: 0, killed: false };
}

function tabCreatedOutput(): string {
  return JSON.stringify({
    id: "cli:tab:create",
    result: {
      type: "tab_created",
      tab: {
        tab_id: "wH:tZ",
        workspace_id: "wH",
      },
      root_pane: {
        pane_id: "wH:pZ",
        tab_id: "wH:tZ",
        workspace_id: "wH",
      },
    },
  });
}

function paneSplitOutput(): string {
  return JSON.stringify({
    id: "cli:pane:split",
    result: {
      type: "pane_info",
      pane: {
        pane_id: "wH:pN",
        tab_id: "wH:tCurrent",
        workspace_id: "wH",
      },
    },
  });
}

function rexPaneOutput(): string {
  return JSON.stringify({
    anchor_id: "block:B",
    block_ids: ["block:N"],
    split_ids: ["split:X"],
    revision: 1,
  });
}

function rexTabOutput(): string {
  return JSON.stringify({
    window_id: "window:W",
    block_ids: ["block:N"],
    revision: 1,
  });
}

function rexResolveOutput(windowId = "window:W"): string {
  return JSON.stringify({
    results: [{
      query: "block:B",
      status: "resolved",
      target: {
        kind: "block",
        session_id: "session:S",
        window_id: windowId,
        block_id: "block:B",
        label: "shell",
        where: "window 1",
      },
    }],
  });
}

function rexFloatOutput(): string {
  return JSON.stringify({
    layer_id: "layer:L",
    block_ids: ["block:N"],
    revision: 1,
  });
}

function rexFloatRequest(command: string[]): string {
  return JSON.stringify({
    session_id: "session:S",
    window_id: "window:W",
    bounds: [0.1, 0.1, 0.8, 0.8],
    focus: true,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: "btw",
        options: {
          command,
          cwd: "/workspace/project",
        },
      },
    },
  });
}

const DIRECTION_CHOICES = ["Right", "Down", "Left", "Up"];

function createHarness(options: HarnessOptions) {
  const calls: ExecCall[] = [];
  const notifications: Array<{ message: string; type: string }> = [];
  const prompts: string[] = [];
  const commands = new Map<string, { handler(args: string, ctx: any): Promise<void> }>();
  const pi = {
    async exec(executable: string, args: string[], execOptions?: ExecCall["options"]) {
      const call = { command: executable, args, options: execOptions };
      calls.push(call);
      return options.exec(call);
    },
    getThinkingLevel: () => "high",
    registerCommand(name: string, registered: { handler(args: string, ctx: any): Promise<void> }) {
      commands.set(name, registered);
    },
  };
  const ctx = {
    cwd: "/workspace/project",
    hasUI: options.hasUI ?? true,
    isProjectTrusted: () => true,
    model: { provider: "openai", id: "gpt-5.2-codex" },
    sessionManager: {
      getSessionFile: () => options.sessionFile === null
        ? undefined
        : options.sessionFile ?? PARENT_SESSION_FILE,
    },
    ui: {
      async select(title: string, choices: string[]) {
        prompts.push(title);
        if (title === "Open BTW in:") {
          assert.deepEqual(choices, options.choices ?? ["New pane in current tab", "New pane in new tab"]);
          return options.selection === null
            ? undefined
            : options.selection ?? "New pane in new tab";
        }
        if (title === "BTW pane direction:") {
          assert.deepEqual(choices, options.directions ?? DIRECTION_CHOICES);
          return options.direction === null ? undefined : options.direction ?? "Right";
        }

        assert.fail(`unexpected selector: ${title}`);
      },
      notify(message: string, type: string) {
        notifications.push({ message, type });
      },
    },
  };

  registerBtwExtension(pi as never, options.env ?? {});
  assert.deepEqual([...commands.keys()], ["btw"]);

  return {
    calls,
    notifications,
    prompts,
    run: (args: string) => commands.get("btw")!.handler(args, ctx),
  };
}

function rexEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    TERM_PROGRAM: "rex",
    REX_SESSION: "session:S",
    REX_BLOCK: "block:B",
    ...extra,
  };
}

const REX_LOCATION_CHOICES = ["New pane in floating window", "New pane in current tab", "New pane in new tab"];

function createRexHarness(options: HarnessOptions) {
  return createHarness({
    choices: REX_LOCATION_CHOICES,
    ...options,
    env: options.env ?? rexEnv(),
  });
}

test("does nothing when Pi has no dialog-capable UI", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    hasUI: false,
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, []);
});

test("creates a focused pane in the current tab when selected", async () => {
  const harness = createHarness({
    env: {
      HERDR_WORKSPACE_ID: "wH",
      HERDR_BIN_PATH: "/opt/herdr/bin/herdr",
    },
    selection: "New pane in current tab",
    exec: ({ args }) => args[1] === "split" ? ok(paneSplitOutput()) : ok(),
  });

  await harness.run("Compare these approaches");

  assert.deepEqual(harness.prompts, ["Open BTW in:", "BTW pane direction:"]);
  assert.deepEqual(harness.calls, [
    {
      command: "/opt/herdr/bin/herdr",
      args: [
        "pane",
        "split",
        "--current",
        "--direction",
        "right",
        "--cwd",
        "/workspace/project",
        "--focus",
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
    {
      command: "/opt/herdr/bin/herdr",
      args: [
        "agent",
        "start",
        "btw-wh-pn",
        "--kind",
        "pi",
        "--pane",
        "wH:pN",
        "--timeout",
        "30000",
        "--",
        "--fork",
        PARENT_SESSION_FILE,
        "--model",
        "openai/gpt-5.2-codex",
        "--thinking",
        "high",
        "--approve",
      ],
      options: { cwd: "/workspace/project", timeout: 35_000 },
    },
    {
      command: "/opt/herdr/bin/herdr",
      args: ["agent", "prompt", "wH:pN", "Compare these approaches"],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Herdr BTW pane wH:pN.", type: "info" },
  ]);
});

test("creates a pane below the current one when Down is selected", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    direction: "Down",
    exec: () => ok(paneSplitOutput()),
  });

  await harness.run("");

  assert.deepEqual(harness.calls[0]?.args, [
    "pane",
    "split",
    "--current",
    "--direction",
    "down",
    "--cwd",
    "/workspace/project",
    "--focus",
  ]);
  assert.equal(harness.calls.length, 2);
});

test("creates a pane left of the current one when Left is selected", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    direction: "Left",
    exec: () => ok(paneSplitOutput()),
  });

  await harness.run("");

  assert.deepEqual(harness.calls.map(({ args }) => args.slice(0, 6)), [
    ["pane", "split", "--current", "--direction", "right", "--cwd"],
    ["pane", "swap", "--pane", "wH:pN", "--direction", "left"],
    ["agent", "start", "btw-wh-pn", "--kind", "pi", "--pane"],
  ]);
});

test("creates a pane above the current one when Up is selected", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    direction: "Up",
    exec: () => ok(paneSplitOutput()),
  });

  await harness.run("");

  assert.deepEqual(harness.calls.map(({ args }) => args.slice(0, 6)), [
    ["pane", "split", "--current", "--direction", "down", "--cwd"],
    ["pane", "swap", "--pane", "wH:pN", "--direction", "up"],
    ["agent", "start", "btw-wh-pn", "--kind", "pi", "--pane"],
  ]);
});

test("closes the new pane when swapping it into place fails", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    direction: "Up",
    exec: ({ args }) => {
      if (args[1] === "split") return ok(paneSplitOutput());
      if (args[1] === "swap") return { stdout: "", stderr: "swap failed", code: 1 };
      return ok();
    },
  });

  await harness.run("question");

  assert.deepEqual(harness.calls.map(({ args }) => args.slice(0, 3)), [
    ["pane", "split", "--current"],
    ["pane", "swap", "--pane"],
    ["pane", "close", "wH:pN"],
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Cannot place Herdr BTW pane above: swap failed", type: "error" },
  ]);
});

test("stops without creating anything when the direction selector is cancelled", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    direction: null,
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, [
    { message: "BTW cancelled.", type: "info" },
  ]);
});

test("does nothing when the location selector is cancelled", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: null,
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, [
    { message: "BTW cancelled.", type: "info" },
  ]);
});

test("creates a focused tab in the current Herdr workspace and starts a BTW Pi session", async () => {
  const harness = createHarness({
    env: {
      HERDR_WORKSPACE_ID: "wH",
      HERDR_BIN_PATH: "/opt/herdr/bin/herdr",
    },
    exec: ({ args }) => args[1] === "create" ? ok(tabCreatedOutput()) : ok(),
  });

  await harness.run("  Explain the failing test  ");

  assert.deepEqual(harness.prompts, ["Open BTW in:"]);
  assert.deepEqual(harness.calls, [
    {
      command: "/opt/herdr/bin/herdr",
      args: [
        "tab",
        "create",
        "--workspace",
        "wH",
        "--cwd",
        "/workspace/project",
        "--label",
        "btw",
        "--focus",
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
    {
      command: "/opt/herdr/bin/herdr",
      args: [
        "agent",
        "start",
        "btw-wh-pz",
        "--kind",
        "pi",
        "--pane",
        "wH:pZ",
        "--timeout",
        "30000",
        "--",
        "--fork",
        PARENT_SESSION_FILE,
        "--model",
        "openai/gpt-5.2-codex",
        "--thinking",
        "high",
        "--approve",
      ],
      options: { cwd: "/workspace/project", timeout: 35_000 },
    },
    {
      command: "/opt/herdr/bin/herdr",
      args: ["agent", "prompt", "wH:pZ", "Explain the failing test"],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Herdr BTW tab wH:tZ.", type: "info" },
  ]);
});

test("opens an idle Pi session when no question is supplied", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    exec: ({ args }) => args[1] === "create" ? ok(tabCreatedOutput()) : ok(),
  });

  await harness.run("   ");

  assert.equal(harness.calls.length, 2);
  assert.equal(harness.calls[0]?.command, "herdr");
  assert.deepEqual(harness.notifications, [
    { message: "Opened Herdr BTW tab wH:tZ.", type: "info" },
  ]);
});

test("does not create a target when the current Pi session is not persisted", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    sessionFile: null,
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot fork BTW: the current Pi session is not persisted.",
      type: "error",
    },
  ]);
});

test("starts a fresh Pi session when the parent session was never written", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    sessionFile: MISSING_SESSION_FILE,
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("  Compare these approaches  ");

  assert.deepEqual(harness.calls, [
    {
      command: "rex",
      args: [
        "split",
        "-s",
        "session:S",
        "-b",
        "block:B",
        "--split=right",
        "-c",
        "/workspace/project",
        "--focus",
        "--json",
        "--",
        "pi",
        "--model",
        "openai/gpt-5.2-codex",
        "--thinking",
        "high",
        "--approve",
        "--",
        "Compare these approaches",
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW pane block:N.", type: "info" },
  ]);
});

test("starts a fresh Pi session in a floating window when the session file is empty", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    sessionFile: EMPTY_SESSION_FILE,
    exec: ({ args }) => args[4] === "target.resolve"
      ? ok(rexResolveOutput())
      : ok(rexFloatOutput()),
  });

  await harness.run("question");

  const request = JSON.parse(harness.calls[1]!.args[5]!);
  assert.deepEqual(request.layout.block.options.command, [
    "pi",
    "--model",
    "openai/gpt-5.2-codex",
    "--thinking",
    "high",
    "--approve",
    "--",
    "question",
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW floating window layer:L.", type: "info" },
  ]);
});

test("starts a fresh Pi session in a Herdr tab without a session file", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    sessionFile: MISSING_SESSION_FILE,
    exec: ({ args }) => args[1] === "create" ? ok(tabCreatedOutput()) : ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls[1]?.args.slice(-6), [
    "--",
    "--model",
    "openai/gpt-5.2-codex",
    "--thinking",
    "high",
    "--approve",
  ]);
  assert.equal(harness.calls[1]?.args.includes("--fork"), false);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Herdr BTW tab wH:tZ.", type: "info" },
  ]);
});

test("does not create a target outside Herdr or Rex", async () => {
  const harness = createHarness({
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot open BTW: this terminal is not inside Herdr or Rex.",
      type: "error",
    },
  ]);
});

test("reports tab creation failures without attempting to start Pi", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    exec: () => ({ stdout: "", stderr: "Herdr server is unavailable", code: 1 }),
  });

  await harness.run("question");

  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot create Herdr BTW tab: Herdr server is unavailable",
      type: "error",
    },
  ]);
});

test("retries agent startup while the new pane shell is still starting", async () => {
  let startAttempts = 0;
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    exec: ({ args }) => {
      if (args[1] === "create") return ok(tabCreatedOutput());
      if (args[1] === "start") {
        startAttempts += 1;
        if (startAttempts === 1) {
          return {
            stdout: "",
            stderr: JSON.stringify({
              error: {
                code: "agent_pane_busy",
                message: "agent target pane is not an available shell",
              },
            }),
            code: 1,
          };
        }
      }
      return ok();
    },
  });

  await harness.run("");

  assert.equal(startAttempts, 2);
  assert.equal(harness.calls.some(({ args }) => args[1] === "close"), false);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Herdr BTW tab wH:tZ.", type: "info" },
  ]);
});

test("closes the new tab when Pi fails to start", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    exec: ({ args }) => {
      if (args[1] === "create") return ok(tabCreatedOutput());
      if (args[1] === "start") {
        return { stdout: "", stderr: "agent did not become ready", code: 1 };
      }
      return ok();
    },
  });

  await harness.run("question");

  assert.deepEqual(harness.calls.map(({ args }) => args.slice(0, 2)), [
    ["tab", "create"],
    ["agent", "start"],
    ["tab", "close"],
  ]);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot start Pi in Herdr BTW tab: agent did not become ready",
      type: "error",
    },
  ]);
});

test("closes only the new pane when Pi fails to start", async () => {
  const harness = createHarness({
    env: { HERDR_WORKSPACE_ID: "wH" },
    selection: "New pane in current tab",
    exec: ({ args }) => {
      if (args[1] === "split") return ok(paneSplitOutput());
      if (args[1] === "start") {
        return { stdout: "", stderr: "agent did not become ready", code: 1 };
      }
      return ok();
    },
  });

  await harness.run("question");

  assert.deepEqual(harness.calls.map(({ args }) => args.slice(0, 3)), [
    ["pane", "split", "--current"],
    ["agent", "start", "btw-wh-pn"],
    ["pane", "close", "wH:pN"],
  ]);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot start Pi in Herdr BTW pane: agent did not become ready",
      type: "error",
    },
  ]);
});

test("creates a focused Rex pane and starts Pi with the question", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("  Compare these approaches  ");

  assert.deepEqual(harness.calls, [
    {
      command: "rex",
      args: [
        "split",
        "-s",
        "session:S",
        "-b",
        "block:B",
        "--split=right",
        "-c",
        "/workspace/project",
        "--focus",
        "--json",
        "--",
        "pi",
        "--fork",
        PARENT_SESSION_FILE,
        "--model",
        "openai/gpt-5.2-codex",
        "--thinking",
        "high",
        "--approve",
        "--",
        "Compare these approaches",
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW pane block:N.", type: "info" },
  ]);
});

test("creates a Rex pane above the current block when Up is selected", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    direction: "Up",
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls[0]?.args.slice(0, 6), [
    "split",
    "-s",
    "session:S",
    "-b",
    "block:B",
    "--split=above",
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW pane block:N.", type: "info" },
  ]);
});

test("creates a Rex pane below the current block when Down is selected", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    direction: "Down",
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls[0]?.args.slice(0, 6), [
    "split",
    "-s",
    "session:S",
    "-b",
    "block:B",
    "--split=below",
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW pane block:N.", type: "info" },
  ]);
});

test("creates a focused Rex tab and starts Pi with the question", async () => {
  const harness = createRexHarness({
    exec: () => ok(rexTabOutput()),
  });

  await harness.run("Explain the failing test");

  assert.deepEqual(harness.calls, [
    {
      command: "rex",
      args: [
        "window",
        "new",
        "-s",
        "session:S",
        "btw",
        "-c",
        "/workspace/project",
        "--focus",
        "--json",
        "--",
        "pi",
        "--fork",
        PARENT_SESSION_FILE,
        "--model",
        "openai/gpt-5.2-codex",
        "--thinking",
        "high",
        "--approve",
        "--",
        "Explain the failing test",
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW tab window:W.", type: "info" },
  ]);
});

test("creates a Rex floating window and starts Pi with the question", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    exec: ({ args }) => args[4] === "target.resolve"
      ? ok(rexResolveOutput())
      : ok(rexFloatOutput()),
  });

  await harness.run("  Compare these approaches  ");

  assert.deepEqual(harness.prompts, ["Open BTW in:"]);
  assert.deepEqual(harness.calls, [
    {
      command: "rex",
      args: [
        "api",
        "call",
        "-s",
        "session:S",
        "target.resolve",
        JSON.stringify({ kinds: ["block"], queries: ["block:B"] }),
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
    {
      command: "rex",
      args: [
        "api",
        "call",
        "-s",
        "session:S",
        "session.new_layer",
        rexFloatRequest([
          "pi",
          "--fork",
          PARENT_SESSION_FILE,
          "--model",
          "openai/gpt-5.2-codex",
          "--thinking",
          "high",
          "--approve",
          "--",
          "Compare these approaches",
        ]),
      ],
      options: { cwd: "/workspace/project", timeout: 10_000 },
    },
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW floating window layer:L.", type: "info" },
  ]);
});

test("reports when the Rex block is not placed in a window", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    exec: () => ok(JSON.stringify({
      results: [{ query: "block:B", status: "not_found", reason: "block is detached" }],
    })),
  });

  await harness.run("question");

  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.notifications, [
    { message: "Cannot open Rex BTW floating window: block is detached", type: "error" },
  ]);
});

test("reports when the resolved Rex block has no window", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    exec: () => ok(JSON.stringify({
      results: [{
        query: "block:B",
        status: "resolved",
        target: {
          kind: "block",
          session_id: "session:S",
          block_id: "block:B",
          label: "shell",
        },
      }],
    })),
  });

  await harness.run("question");

  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot open Rex BTW floating window: block block:B is not placed in a window",
      type: "error",
    },
  ]);
});

test("reports Rex floating window creation failures", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    exec: ({ args }) => args[4] === "target.resolve"
      ? ok(rexResolveOutput())
      : { stdout: "", stderr: "layer limit reached", code: 1 },
  });

  await harness.run("question");

  assert.deepEqual(harness.notifications, [
    { message: "Cannot create Rex BTW floating window: layer limit reached", type: "error" },
  ]);
});

test("reports malformed Rex floating window responses", async () => {
  const harness = createRexHarness({
    selection: "New pane in floating window",
    exec: ({ args }) => args[4] === "target.resolve"
      ? ok(rexResolveOutput())
      : ok(JSON.stringify({ block_ids: ["block:N"] })),
  });

  await harness.run("question");

  assert.deepEqual(harness.notifications, [
    { message: "Cannot read the Rex BTW floating window response: response is missing layer_id", type: "error" },
  ]);
});

test("opens an idle Rex Pi session without a question argument", async () => {
  const harness = createRexHarness({
    exec: () => ok(rexTabOutput()),
  });

  await harness.run("   ");

  assert.equal(harness.calls.length, 1);
  assert.deepEqual(harness.calls[0]?.args.slice(-8), [
    "pi",
    "--fork",
    PARENT_SESSION_FILE,
    "--model",
    "openai/gpt-5.2-codex",
    "--thinking",
    "high",
    "--approve",
  ]);
  assert.deepEqual(harness.notifications, [
    { message: "Opened Rex BTW tab window:W.", type: "info" },
  ]);
});

test("detects Rex from REX_SESSION and REX_BLOCK without TERM_PROGRAM", async () => {
  const harness = createRexHarness({
    env: { REX_SESSION: "session:S", REX_BLOCK: "block:B" },
    selection: "New pane in current tab",
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("question");

  assert.equal(harness.calls[0]?.command, "rex");
  assert.equal(harness.notifications[0]?.message, "Opened Rex BTW pane block:N.");
});

test("prefers Rex when the Rex environment is active", async () => {
  const harness = createRexHarness({
    env: rexEnv({ HERDR_WORKSPACE_ID: "wH" }),
    selection: "New pane in current tab",
    exec: () => ok(rexPaneOutput()),
  });

  await harness.run("question");

  assert.equal(harness.calls[0]?.command, "rex");
  assert.equal(harness.notifications[0]?.message, "Opened Rex BTW pane block:N.");
});

test("prefers Herdr when Herdr sets TERM_PROGRAM in a nested Rex pane", async () => {
  const harness = createHarness({
    env: {
      ...rexEnv(),
      TERM_PROGRAM: "herdr",
      HERDR_WORKSPACE_ID: "wH",
    },
    exec: () => ok(tabCreatedOutput()),
  });

  await harness.run("question");

  assert.equal(harness.calls[0]?.command, "herdr");
  assert.equal(harness.notifications[0]?.message, "Opened Herdr BTW tab wH:tZ.");
});

test("reports Rex creation failures", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    exec: () => ({ stdout: "", stderr: "rex server is unavailable", code: 1 }),
  });

  await harness.run("question");

  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot create Rex BTW pane: rex server is unavailable",
      type: "error",
    },
  ]);
});

test("reports malformed Rex creation responses", async () => {
  const harness = createRexHarness({
    selection: "New pane in current tab",
    exec: () => ok(JSON.stringify({ anchor_id: "block:B" })),
  });

  await harness.run("question");

  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot read the Rex BTW pane response: response is missing block_ids",
      type: "error",
    },
  ]);
});

test("reports missing Rex session variables", async () => {
  const harness = createRexHarness({
    env: { TERM_PROGRAM: "rex", REX_SESSION: "session:S" },
    exec: () => ok(),
  });

  await harness.run("question");

  assert.deepEqual(harness.calls, []);
  assert.deepEqual(harness.notifications, [
    {
      message: "Cannot open BTW: Rex did not provide REX_SESSION and REX_BLOCK.",
      type: "error",
    },
  ]);
});
