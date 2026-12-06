/**
 * TUI smoke test: the profiles must start in interactive mode, not just in
 * `-p` and RPC. A pty is required, so this is util-linux `script` on Linux and
 * skips elsewhere; it drives `/quit`, which exits the TUI cleanly, instead of
 * signalling the process.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { installPrompts } from "./helpers/profile-prompts.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const CLI = join(ROOT, "node_modules/@earendil-works/pi-coding-agent/dist/cli.js");
const PROVIDER = join(ROOT, "tests/helpers/scripted-provider.ts");

function ptyAvailable(): boolean {
  if (process.platform !== "linux") return false;
  const probe = spawnSync("script", ["--version"], { encoding: "utf8" });
  return probe.status === 0 && /util-linux/i.test(probe.stdout ?? "");
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

type Started = { output: string; code: number | null; signal: NodeJS.Signals | null };

/** Start pi in a pty, wait for it to paint, then quit with `/quit`. */
function runTui(
  t: { after(fn: () => void): void }, extension: string, dirs: { agentDir: string; sessions: string; work: string },
): Promise<Started> {
  // Run in an empty directory: a project trust prompt would swallow the quit keystroke.
  const child = spawn("script", ["-qec", [
    process.execPath, CLI, "--offline", "-e", PROVIDER, "-e", extension,
    "--model", "scripted/main", "--session-dir", dirs.sessions,
  ].map(shellQuote).join(" "), "/dev/null"], {
    cwd: dirs.work,
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, PI_CODING_AGENT_DIR: dirs.agentDir },
  });
  t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
  return new Promise((resolve, reject) => {
    // Send one prompt once the extension notice has painted, then quit when the
    // scripted reply is on screen, so a slow start cannot eat a keystroke.
    let prompted = false;
    let quitSent = false;
    const prompt = () => {
      if (prompted) return;
      prompted = true;
      child.stdin.write("hi\r");
    };
    const quit = () => {
      if (quitSent) return;
      quitSent = true;
      child.stdin.write("/quit\r");
    };
    const poll = setInterval(() => {
      if (!prompted && output.includes(`${extension.split("/").pop()}`)) setTimeout(prompt, 1_500);
      else if (prompted && !quitSent && /main:read|main:sections/.test(output)) setTimeout(quit, 1_000);
    }, 200);
    const fallback = setTimeout(quit, 20_000);
    const giveUp = setTimeout(() => { child.kill("SIGKILL"); reject(new Error(`TUI did not quit:\n${output.slice(-2000)}`)); }, 45_000);
    child.on("error", reject);
    child.on("exit", (code, signal) => {
      clearInterval(poll);
      clearTimeout(fallback);
      clearTimeout(giveUp);
      resolve({ output, code, signal });
    });
  });
}

for (const profile of ["advisor", "orchestrator"] as const) {
  test(`the ${profile} profile starts and quits cleanly in the TUI`, { skip: !ptyAvailable() && "no util-linux script(1) for a pty" }, async (t) => {
    const root = mkdtempSync(join(tmpdir(), `pi-profiles-tui-${profile}-`));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dirs = { agentDir: join(root, "agent"), sessions: join(root, "sessions"), work: join(root, "work") };
    for (const dir of Object.values(dirs)) mkdirSync(dir);
    installPrompts(dirs.agentDir);
    const run = await runTui(t, join(ROOT, `profiles/${profile}.ts`), dirs);

    assert.equal(run.signal, null, run.output.slice(-3000));
    assert.equal(run.code, 0, run.output.slice(-3000));
    assert.doesNotMatch(run.output, /Failed to load extension|already registered|Tool ".*" conflicts/i);
    assert.match(run.output, new RegExp(`${profile}\\.ts`), "the profile extension is listed as loaded");
    assert.equal(readdirSync(dirs.sessions).filter((file) => file.endsWith(".jsonl")).length, 1, "the TUI session was created");
  });
}
