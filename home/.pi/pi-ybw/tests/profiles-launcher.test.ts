import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { buildArgs, PROFILES, readCoordinator, scanArgs } from "../profiles/launcher.mjs";

const DIR = "/agent";
const coordinator = { model: "magpie/group/opus", thinking: "high" };

test("pi-advisor adds only the extension and its session dir, never a model", () => {
  assert.deepEqual(buildArgs("advisor", ["-p", "hi"], { dir: DIR, coordinator }),
    ["-e", PROFILES.advisor.entry, "--session-dir", "/agent/sessions-advisor", "-p", "hi"]);
});

test("pi-orchestrator picks the coordinator model only for a new session without an explicit model", () => {
  const fresh = buildArgs("orchestrator", [], { dir: DIR, coordinator });
  assert.deepEqual(fresh, ["-e", PROFILES.orchestrator.entry, "--session-dir", "/agent/sessions-orchestrator",
    "--model", "magpie/group/opus", "--thinking", "high"]);
  for (const args of [["-c"], ["--continue"], ["-r"], ["--resume"], ["--session", "x"], ["--session-id", "x"], ["--fork", "x"],
    ["--model", "m"], ["--model=m"], ["--provider", "p"], ["--models", "a,b"]]) {
    assert.ok(!buildArgs("orchestrator", args, { dir: DIR, coordinator }).includes("magpie/group/opus"), args.join(" "));
  }
  // An explicit --thinking wins over the configured coordinator thinking.
  const thinking = buildArgs("orchestrator", ["--thinking", "low"], { dir: DIR, coordinator });
  assert.deepEqual(thinking.slice(-4), ["--model", "magpie/group/opus", "--thinking", "low"]);
  assert.ok(!buildArgs("orchestrator", [], { dir: DIR, coordinator: {} }).includes("--model"));
});

test("option values are not mistaken for options, and `--` ends option scanning", () => {
  assert.ok(!scanArgs(["--append-system-prompt", "-c"]).has("-c"));
  assert.ok(!scanArgs(["--", "-c"]).has("-c"));
  assert.ok(scanArgs(["--model=x"]).has("--model"));
  assert.ok(buildArgs("orchestrator", ["-p", "--", "--model"], { dir: DIR, coordinator }).includes("magpie/group/opus"));
});

test("explicit session options and pi subcommands pass through", () => {
  for (const args of [["--session-dir", "/x"], ["--no-session"]]) {
    assert.ok(!buildArgs("advisor", args, { dir: DIR }).includes("/agent/sessions-advisor"), args.join(" "));
  }
  for (const args of [["install", "npm:x"], ["config"], ["--help"], ["-v"], ["--list-models"], ["--export", "s.jsonl"]]) {
    assert.deepEqual(buildArgs("orchestrator", args, { dir: DIR, coordinator }), args);
  }
});

test("the launcher reads only the coordinator from config and survives a broken file", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-profiles-launcher-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.deepEqual(readCoordinator(dir), {});
  writeFileSync(join(dir, "pi-profiles.json"), JSON.stringify({ orchestrator: { coordinator: { defaultModel: " legacy ", thinking: "low" } } }));
  assert.deepEqual(readCoordinator(dir), { model: "legacy", thinking: "low" });
  mkdirSync(join(dir, "profiles"), { recursive: true });
  writeFileSync(join(dir, "profiles", "config.json"), JSON.stringify({ orchestrator: { coordinator: { defaultModel: " m ", thinking: "high" } } }));
  assert.deepEqual(readCoordinator(dir), { model: "m", thinking: "high" });
  writeFileSync(join(dir, "profiles", "config.json"), "{");
  assert.deepEqual(readCoordinator(dir), {});
});

test("the bin script runs pi with the rewritten argv, forwards SIGTERM, and keeps the exit status", { skip: process.platform === "win32" }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-profiles-bin-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const fake = join(dir, "pi");
  const out = join(dir, "args.json");
  writeFileSync(fake, `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.argv.slice(2)));
if (process.argv.includes("--wait")) { process.on("SIGTERM", () => process.exit(7)); setInterval(() => {}, 1000); }
else process.exit(process.argv.includes("--fail") ? 3 : 0);
`);
  chmodSync(fake, 0o755);
  const bin = fileURLToPath(new URL("../profiles/bin/pi-advisor.mjs", import.meta.url));
  const env = { ...process.env, PI_PROFILES_PI: fake, PI_CODING_AGENT_DIR: dir };
  const run = (args: string[], kill = false) => new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, [bin, ...args], { env, stdio: "ignore" });
    if (kill) setTimeout(() => child.kill("SIGTERM"), 500);
    child.on("exit", (code) => resolve(code));
  });
  assert.equal(await run(["-p", "hi"]), 0);
  assert.deepEqual(JSON.parse(readFileSync(out, "utf8")), ["-e", PROFILES.advisor.entry, "--session-dir", join(dir, "sessions-advisor"), "-p", "hi"]);
  assert.equal(await run(["--fail"]), 3);
  assert.equal(await run(["--wait"], true), 7);
});
