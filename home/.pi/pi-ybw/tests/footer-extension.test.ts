import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test from "node:test";
import footerExtension from "../extensions/footer/index.ts";
import { readDivergence } from "../extensions/footer/git.ts";
import { createExtensionHarness } from "./helpers/extension.ts";

function setup(mode = "tui") {
  const harness = createExtensionHarness(footerExtension);
  const installs: Array<((...args: any[]) => any) | undefined> = [];
  Object.assign(harness.ctx, {
    mode,
    cwd: tmpdir(),
    model: { provider: "magpie", id: "group/opus", reasoning: true },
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
  return { harness, installs, mount };
}

test("installs a footer that renders the session snapshot in the TUI", async (t) => {
  const { harness, mount } = setup();
  await harness.emit("session_start");
  const footer = mount();
  t.after(() => footer.dispose());
  const [line] = footer.render(100);
  assert.ok(line.startsWith(`${basename(tmpdir())} `), line);
  assert.match(line, /first line {2}second {2}group\/opus high · ▰▰▱▱▱▱▱▱ 25%\/200k$/);
  assert.equal(line.length, 100);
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

test("reads ahead and behind counts against the upstream", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "pi-footer-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], {
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" },
    stdio: "pipe",
  });
  const upstream = join(root, "upstream");
  const local = join(root, "local");
  execFileSync("git", ["init", "-q", "-b", "main", upstream]);
  git(upstream, "commit", "-q", "--allow-empty", "-m", "base");
  execFileSync("git", ["clone", "-q", upstream, local]);
  assert.equal(await readDivergence(root), undefined);
  assert.deepEqual(await readDivergence(local), { ahead: 0, behind: 0 });
  git(upstream, "commit", "-q", "--allow-empty", "-m", "remote");
  writeFileSync(join(local, "file"), "x");
  git(local, "add", "file");
  git(local, "commit", "-q", "-m", "local");
  git(local, "fetch", "-q");
  assert.deepEqual(await readDivergence(local), { ahead: 1, behind: 1 });
});
