import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  createAgentSession,
  DefaultResourceLoader,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";

import oppi from "../extensions/oppi/index.ts";
import { createExtensionHarness } from "./helpers/extension.ts";

const ENV_KEYS = ["OPPI_TOOLS", "OPPI_PROMPT", "OPPI_BASH_TIMEOUT", "OPPI_MAX_OUTPUT_CHARS", "OPPI_OUTPUT_DIR"];

function harnessWith(env: Record<string, string | undefined>) {
  const saved = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]));
  for (const name of ENV_KEYS) delete process.env[name];
  Object.assign(process.env, Object.fromEntries(Object.entries(env).filter(([, value]) => value !== undefined)));
  try {
    return createExtensionHarness(oppi);
  } finally {
    for (const name of ENV_KEYS) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

async function withCleanEnv<T>(fn: () => Promise<T>): Promise<T> {
  const saved = Object.fromEntries(ENV_KEYS.map((name) => [name, process.env[name]]));
  for (const name of ENV_KEYS) delete process.env[name];
  try {
    return await fn();
  } finally {
    for (const name of ENV_KEYS) {
      const value = saved[name];
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

test("registers through the real Pi runtime and overrides the built-in tools", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "pi-oppi-"));
  try {
    await withCleanEnv(async () => {
      const settingsManager = SettingsManager.inMemory();
      const resourceLoader = new DefaultResourceLoader({
        cwd,
        agentDir: cwd,
        settingsManager,
        noExtensions: true,
        noSkills: true,
        noThemes: true,
        noPromptTemplates: true,
        noContextFiles: true,
        extensionFactories: [oppi],
      });
      await resourceLoader.reload();
      const modelRuntime = await ModelRuntime.create({
        authPath: join(cwd, "auth.json"),
        modelsPath: null,
        refreshOnCreate: false,
      });
      const { session, extensionsResult } = await createAgentSession({
        cwd,
        agentDir: cwd,
        modelRuntime,
        resourceLoader,
        settingsManager,
        sessionManager: SessionManager.inMemory(cwd),
      });
      try {
        assert.deepEqual(extensionsResult.errors, []);
        const tools = session.getAllTools();
        const names = tools.map((tool) => tool.name);
        for (const name of ["bash", "read", "edit", "write"]) assert.ok(names.includes(name), names.join(","));

        const bash = session.getToolDefinition("bash");
        assert.match(bash!.description, /Stopped after 300s/);
        assert.match(session.getToolDefinition("edit")!.description, /result shows the changed lines/);
        assert.match(session.getToolDefinition("read")!.description, /returned with its path/);
      } finally {
        session.dispose();
      }
    });
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
});

test("replaces the four tools and leaves the prompt alone by default", async () => {
  const h = harnessWith({});
  assert.deepEqual([...h.tools.keys()].sort(), ["bash", "edit", "read", "write"]);

  const results = await h.emit("before_agent_start", {
    systemPrompt: "BASE",
    systemPromptOptions: { cwd: "/repo", contextFiles: [] },
  });
  assert.deepEqual(results, []);
});

test("OPPI_TOOLS=off registers nothing", () => {
  const h = harnessWith({ OPPI_TOOLS: "off" });
  assert.equal(h.tools.size, 0);
});

test("OPPI_PROMPT=append adds the operating notes after Pi's prompt", async () => {
  const h = harnessWith({ OPPI_PROMPT: "append", OPPI_BASH_TIMEOUT: "42", OPPI_MAX_OUTPUT_CHARS: "900" });
  const [result] = await h.emit("before_agent_start", {
    systemPrompt: "BASE",
    systemPromptOptions: { cwd: "/repo", contextFiles: [] },
  });

  assert.ok(result.systemPrompt.startsWith("BASE\n\nOperating notes:\n"));
  assert.match(result.systemPrompt, /stopped after 42s/);
  assert.match(result.systemPrompt, /over 900 chars/);
});

test("OPPI_PROMPT=full replaces the prompt and keeps project context", async () => {
  const h = harnessWith({ OPPI_PROMPT: "full", OPPI_BASH_TIMEOUT: "42" });
  const [result] = await h.emit("before_agent_start", {
    systemPrompt: "BASE",
    systemPromptOptions: { cwd: "/repo", contextFiles: [{ path: "/repo/AGENTS.md", content: "rule" }] },
  });

  assert.ok(result.systemPrompt.startsWith("You are oppi"));
  assert.match(result.systemPrompt, /Instructions from \/repo\/AGENTS\.md:\nrule/);
  assert.ok(result.systemPrompt.endsWith("Working directory: /repo"));
});
