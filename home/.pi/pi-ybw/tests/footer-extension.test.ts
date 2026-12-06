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

test("embeds profile icon, compact thinking, and location/badge in editor borders when setEditorComponent is available", async (t) => {
  const { visibleWidth } = await import("@earendil-works/pi-tui");
  const { harness, installs, theme } = setup();
  const editors: Array<((...args: any[]) => any) | undefined> = [];
  const fgCalls: Array<[string, string]> = [];
  const thinkingCalls: string[] = [];
  const recordingTheme = {
    ...theme,
    fg: (color: string, text: string) => { fgCalls.push([color, text]); return text; },
    getThinkingBorderColor: (level: string) => (text: string) => { thinkingCalls.push(level); return text; },
  };
  let thinkingLevel: string = "xhigh";
  harness.ctx.cwd = "/tmp/dotfiles";
  harness.ctx.model = { provider: "deepseek", id: "deepseek", name: "deepseek", reasoning: true };
  harness.ctx.getContextUsage = () => ({ tokens: 3_560, contextWindow: 356_000, percent: 1 });
  harness.pi.getThinkingLevel = () => thinkingLevel as any;
  harness.ctx.ui.theme = recordingTheme;
  harness.ctx.ui.setEditorComponent = (factory: any) => editors.push(factory);

  await harness.emit("session_start");
  const statuses = new Map<string, string>();
  const footerData = {
    getGitBranch: () => "master",
    getExtensionStatuses: () => statuses,
    onBranchChange: () => () => {},
  };
  const footer = installs.at(-1)!({ requestRender() {} }, recordingTheme, footerData);
  t.after(() => footer.dispose());
  assert.deepEqual(footer.render(100), [], "bottom footer row is eliminated");

  const fakeTui = { requestRender() {}, terminal: { rows: 40 } };
  const editorTheme = { borderColor: (s: string) => s, selectList: {} };
  const editor = editors.at(-1)!(fakeTui, editorTheme, { matches: () => false });
  editor.setWorkingStatusIndicator({ renderInBorder: () => "⋮ Working" });

  // 1) Three profile icons + theme colors: default pi (π/muted), advisor (✦/mdLink), orchestrator (❖/accent)
  const profileCases: Array<[string | undefined, string, string]> = [
    [undefined, "π", "muted"],
    ["advisor", "✦", "mdLink"],
    ["orchestrator", "❖", "accent"],
  ];
  for (const [profile, icon, color] of profileCases) {
    statuses.clear();
    if (profile) statuses.set("pi-profile", profile);
    fgCalls.length = 0;
    const lines = editor.render(100);
    assert.equal(visibleWidth(lines[0]!), 100);
    assert.match(lines[0]!, new RegExp(`── ⋮ Working ─+ ${icon} deepseek\\[X\\] · 1%\\/356k ──`));
    assert.ok(fgCalls.some(([c, text]) => c === color && text === icon), `expected ${icon} with ${color}`);
    assert.ok(fgCalls.some(([c, text]) => c === "dim" && text === "["), "expected [ with dim/separator color");
    assert.ok(fgCalls.some(([c, text]) => c === "dim" && text === "]"), "expected ] with dim/separator color");
  }

  // 2) Single-letter thinking abbreviations (m/L/M/H/X) and off omission, using Pi's thinking border color
  const thinkingCases: Array<[string, string | null]> = [
    ["minimal", "m"],
    ["low", "L"],
    ["medium", "M"],
    ["high", "H"],
    ["xhigh", "X"],
    ["off", null],
  ];
  statuses.set("pi-profile", "orchestrator");
  for (const [level, abbr] of thinkingCases) {
    thinkingLevel = level;
    thinkingCalls.length = 0;
    await harness.emit("thinking_level_select");
    const top = editor.render(100)[0]!;
    assert.equal(visibleWidth(top), 100);
    if (abbr) {
      assert.match(top, new RegExp(`❖ deepseek\\[${abbr}\\] · 1%\\/356k ──`));
      assert.ok(thinkingCalls.includes(level), `expected getThinkingBorderColor(${level})`);
    } else {
      assert.match(top, /❖ deepseek · 1%\/356k ──/);
    }
  }
  thinkingLevel = "xhigh";
  await harness.emit("thinking_level_select");

  // 3) Bottom border: idle shows only right-aligned dotfiles (master); active badge appears on left without leaking pi-profile
  const idleDesktopBottom = editor.render(100).at(-1)!;
  assert.equal(visibleWidth(idleDesktopBottom), 100);
  assert.match(idleDesktopBottom, /^─+ dotfiles \(master\) ──$/);
  assert.doesNotMatch(idleDesktopBottom, /orchestrator/i);

  statuses.set("pi-profile-badge", "Tasks 2/4");
  const busyDesktopBottom = editor.render(100).at(-1)!;
  assert.equal(visibleWidth(busyDesktopBottom), 100);
  assert.match(busyDesktopBottom, /^── Tasks 2\/4 ─+ dotfiles \(master\) ──$/);

  // 4) 64-col mobile width
  statuses.set("pi-profile", "advisor");
  statuses.set("pi-profile-badge", "1/3 calls");
  const mobile = editor.render(64);
  assert.equal(visibleWidth(mobile[0]!), 64);
  assert.match(mobile[0]!, /⋮ Working/);
  assert.match(mobile[0]!, /✦ deepseek\[X\]/);
  assert.equal(visibleWidth(mobile.at(-1)!), 64);
  assert.match(mobile.at(-1)!, /^── 1\/3 calls ─+ dotfiles \(master\) ──$/);

  statuses.delete("pi-profile-badge");
  const idleMobileBottom = editor.render(64).at(-1)!;
  assert.equal(visibleWidth(idleMobileBottom), 64);
  assert.match(idleMobileBottom, /^─+ dotfiles \(master\) ──$/);

  // 5) /footer toggles off and back on
  await harness.command("footer");
  assert.equal(editors.at(-1), undefined);
  assert.equal(installs.at(-1), undefined);
  await harness.command("footer");
  assert.equal(typeof editors.at(-1), "function");
  assert.equal(typeof installs.at(-1), "function");
});
