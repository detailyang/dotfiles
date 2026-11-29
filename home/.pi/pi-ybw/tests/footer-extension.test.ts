import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { basename } from "node:path";
import test from "node:test";
import footerExtension from "../extensions/footer/index.ts";
import { createExtensionHarness } from "./helpers/extension.ts";

function setup(mode = "tui") {
  const harness = createExtensionHarness(footerExtension);
  const installs: Array<((...args: any[]) => any) | undefined> = [];
  Object.assign(harness.ctx, {
    mode,
    cwd: tmpdir(),
    model: { provider: "magpie", id: "group/opus", name: "Opus 4.5", reasoning: true },
    getContextUsage: () => ({ tokens: 50_000, contextWindow: 200_000, percent: 25 }),
  });
  harness.ctx.ui.setFooter = (factory: any) => installs.push(factory);
  harness.pi.getThinkingLevel = () => "high";
  const theme = {
    fg: (_color: string, text: string) => text,
    bold: (text: string) => text,
    getThinkingBorderColor: () => (text: string) => text,
  };
  const footerData = {
    getGitBranch: () => null,
    getExtensionStatuses: () => new Map([["b", "second"], ["a", "first\nline"], ["c", "  "]]),
    onBranchChange: () => () => {},
  };
  const mount = () => installs.at(-1)!({ requestRender() {} }, theme, footerData);
  return { harness, installs, mount, theme, footerData };
}

test("installs a footer that renders the session snapshot in the TUI", async (t) => {
  const { harness, mount } = setup();
  await harness.emit("session_start");
  const footer = mount();
  t.after(() => footer.dispose());
  const [line, status] = footer.render(100);
  assert.ok(line.startsWith(`${basename(tmpdir())} `), line);
  assert.match(line, /Opus 4\.5 high · 25%\/200k$/);
  assert.equal(line.length, 100);
  assert.equal(status, "first line  second");
});

test("directory, branch, and model use distinct theme colors", async () => {
  const { harness, installs, theme, footerData } = setup();
  await harness.emit("session_start");
  const calls: Array<[string, string]> = [];
  const recording = { ...theme, fg: (color: string, text: string) => { calls.push([color, text]); return text; } };
  const footer = installs.at(-1)!({ requestRender() {} }, recording, { ...footerData, getGitBranch: () => "main" });
  footer.render(100);
  footer.dispose();
  assert.deepEqual(calls.find(([, text]) => text === basename(tmpdir())), ["accent", basename(tmpdir())]);
  assert.deepEqual(calls.find(([, text]) => text === "main"), ["mdLink", "main"]);
  assert.deepEqual(calls.find(([, text]) => text === "Opus 4.5"), ["text", "Opus 4.5"]);
});

test("/footer toggles between this footer and Pi's default", async () => {
  const { harness, installs } = setup();
  await harness.emit("session_start");
  await harness.command("footer");
  assert.equal(installs.at(-1), undefined);
  await harness.command("footer");
  assert.equal(typeof installs.at(-1), "function");
});

test("does not install outside the TUI", async () => {
  const { harness, installs } = setup("print");
  await harness.emit("session_start");
  assert.deepEqual(installs, []);
});
