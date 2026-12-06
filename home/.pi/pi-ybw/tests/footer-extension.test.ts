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

test("embeds model in top border and dir/branch/profile in bottom border when setEditorComponent is available", async (t) => {
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const { harness, installs, theme } = setup();
  const editors: Array<((...args: any[]) => any) | undefined> = [];
  harness.ctx.cwd = "/tmp/dotfiles";
  harness.ctx.model = { provider: "deepseek", id: "deepseek", name: "deepseek", reasoning: true };
  harness.ctx.getContextUsage = () => ({ tokens: 3_560, contextWindow: 356_000, percent: 1 });
  harness.pi.getThinkingLevel = () => "xhigh";
  harness.ctx.ui.theme = theme;
  harness.ctx.ui.setEditorComponent = (factory: any) => editors.push(factory);

  await harness.emit("session_start");
  const statuses = new Map<string, string>([["pi-profile", "Orchestrator"]]);
  const footerData = {
    getGitBranch: () => "master",
    getExtensionStatuses: () => statuses,
    onBranchChange: () => () => {},
  };
  const footer = installs.at(-1)!({ requestRender() {} }, theme, footerData);
  t.after(() => footer.dispose());
  assert.deepEqual(footer.render(100), [], "bottom footer row is eliminated");

  const fakeTui = { requestRender() {}, terminal: { rows: 40 } };
  const editorTheme = { borderColor: (s: string) => s, selectList: {} };
  const editor = editors.at(-1)!(fakeTui, editorTheme, { matches: () => false });
  editor.setWorkingStatusIndicator({ renderInBorder: () => "⋮ Working" });

  const desktop = editor.render(100);
  assert.equal(visibleWidth(desktop[0]!), 100);
  assert.match(desktop[0]!, /── ⋮ Working ─+ deepseek xhigh · 1%\/356k ──/);
  assert.equal(visibleWidth(desktop.at(-1)!), 100);
  assert.match(desktop.at(-1)!, /── dotfiles \(master\) · Orchestrator ─+/);

  const mobile = editor.render(64);
  assert.equal(visibleWidth(mobile[0]!), 64);
  assert.match(mobile[0]!, /⋮ Working/);
  assert.match(mobile[0]!, /deepseek xhigh/);
  assert.equal(visibleWidth(mobile.at(-1)!), 64);
  assert.match(mobile.at(-1)!, /── dotfiles \(master\) · Orchestrator ─+/);

  statuses.clear();
  const idleBottom = editor.render(64).at(-1)!;
  assert.match(idleBottom, /── dotfiles \(master\) ─+/);
  assert.doesNotMatch(idleBottom, /Orchestrator/);

  await harness.command("footer");
  assert.equal(editors.at(-1), undefined);
  assert.equal(installs.at(-1), undefined);
});
