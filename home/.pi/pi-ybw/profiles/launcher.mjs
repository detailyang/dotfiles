/**
 * Shared launcher for `pi-advisor` and `pi-orchestrator`.
 *
 * It only rewrites argv: load the profile extension with `-e`, give the profile
 * its own session directory, and (orchestrator only) pick the coordinator model
 * for a new session. Everything else passes through to `pi` untouched, so TUI,
 * `-p`, `--mode json|rpc`, and pi subcommands keep their behavior.
 *
 * Plain JavaScript on purpose: it runs before Pi, on any Node Pi supports.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));

export const PROFILES = {
  advisor: { entry: join(HERE, "advisor.ts"), sessions: "sessions-advisor" },
  orchestrator: { entry: join(HERE, "orchestrator.ts"), sessions: "sessions-orchestrator" },
};

/** Pi options that consume the next argument (pi 1.7 accepts no `--flag=value` for these). */
const VALUE_FLAGS = new Set([
  "--provider", "--model", "--api-key", "--system-prompt", "--append-system-prompt", "--name", "-n",
  "--session", "--session-id", "--fork", "--session-dir", "--models", "--tools", "-t", "--exclude-tools", "-xt",
  "--thinking", "--export", "--extension", "-e", "--skill", "--prompt-template", "--theme", "--mode", "--tui-mode",
]);
/** Leading words that make pi run a command instead of a session. */
const SUBCOMMANDS = new Set(["install", "remove", "uninstall", "update", "list", "config", "mcp"]);
/** Options that print and exit, or pick an existing session. */
const PASSTHROUGH = new Set(["-h", "--help", "-v", "--version", "--list-models", "--export"]);
const RESUME = new Set(["-c", "--continue", "-r", "--resume", "--session", "--session-id", "--fork"]);

export function agentDir(env = process.env) {
  const dir = env.PI_CODING_AGENT_DIR;
  if (!dir) return join(homedir(), ".pi", "agent");
  if (dir === "~") return homedir();
  return dir.startsWith("~/") ? join(homedir(), dir.slice(2)) : dir;
}

/** Scan pi's options up to `--`; values of value-taking options are skipped. */
export function scanArgs(args) {
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--") break;
    if (!arg.startsWith("-")) continue;
    const name = arg.includes("=") ? arg.slice(0, arg.indexOf("=")) : arg;
    seen.add(name);
    if (VALUE_FLAGS.has(arg)) index += 1;
  }
  return seen;
}

/** Read only what the launcher needs; the extension validates the full file. */
export function readCoordinator(dir) {
  const primary = join(dir, "profiles", "config.json");
  const legacy = join(dir, "pi-profiles.json");
  const path = existsSync(primary) ? primary : existsSync(legacy) ? legacy : primary;
  if (!existsSync(path)) return {};
  try {
    const coordinator = JSON.parse(readFileSync(path, "utf8"))?.orchestrator?.coordinator ?? {};
    const model = typeof coordinator.defaultModel === "string" && coordinator.defaultModel.trim()
      ? coordinator.defaultModel.trim() : undefined;
    const thinking = typeof coordinator.thinking === "string" ? coordinator.thinking : undefined;
    return { model, thinking };
  } catch (error) {
    process.stderr.write(`pi-orchestrator: ignoring ${path}: ${error instanceof Error ? error.message : error}\n`);
    return {};
  }
}

/**
 * Build pi's argv. Returns the arguments unchanged for subcommands and
 * print-and-exit options, which take no extension or session flags.
 */
export function buildArgs(profile, args, { dir = agentDir(), coordinator } = {}) {
  const spec = PROFILES[profile];
  if (!spec) throw new Error(`unknown profile ${profile}`);
  if (args.length > 0 && SUBCOMMANDS.has(args[0])) return [...args];
  const seen = scanArgs(args);
  if ([...PASSTHROUGH].some((flag) => seen.has(flag))) return [...args];

  const added = ["-e", spec.entry];
  if (!seen.has("--session-dir") && !seen.has("--no-session")) {
    added.push("--session-dir", join(dir, spec.sessions));
  }
  if (profile === "orchestrator") {
    // A new session starts on the coordinator model; a resumed one keeps the
    // model it recorded, and an explicit --model/--provider always wins.
    const explicit = seen.has("--model") || seen.has("--provider") || seen.has("--models");
    const resumed = [...RESUME].some((flag) => seen.has(flag));
    const { model, thinking } = coordinator ?? readCoordinator(dir);
    if (!explicit && !resumed && model) {
      added.push("--model", model);
      if (thinking && !seen.has("--thinking")) added.push("--thinking", thinking);
    }
  }
  return [...added, ...args];
}

/** Run pi with the profile and exit with its status, forwarding termination signals. */
export function launch(profile, args = process.argv.slice(2)) {
  const pi = process.env.PI_PROFILES_PI ?? "pi";
  const child = spawn(pi, buildArgs(profile, args), { stdio: "inherit" });
  const forward = (signal) => () => { if (child.exitCode === null) child.kill(signal); };
  // Ctrl+C reaches pi directly through the shared process group; only forward
  // signals sent to the launcher alone, such as `kill <pid>`.
  for (const signal of ["SIGTERM", "SIGHUP"]) process.on(signal, forward(signal));
  process.on("SIGINT", () => {});
  child.on("error", (error) => {
    process.stderr.write(`pi-${profile}: cannot run ${pi}: ${error.message}\n`);
    process.exit(127);
  });
  child.on("exit", (code, signal) => {
    if (signal) {
      process.removeAllListeners(signal);
      process.kill(process.pid, signal);
      return;
    }
    process.exit(code ?? 1);
  });
}
