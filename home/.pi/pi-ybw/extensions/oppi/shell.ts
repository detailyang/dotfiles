/**
 * Running a bash command so that its output cannot block the call and background jobs
 * survive it: stdout and stderr go to a file, not a pipe, and a timeout stops only what a
 * timeout should stop.
 */

import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { getAgentDir, getShellConfig } from "@earendil-works/pi-coding-agent";

const WIN = process.platform === "win32";
/** signal 2 -> bit 1 of the SigIgn mask in /proc/<pid>/status. */
const SIGINT_BIT = 1n << 1n;
const KILL_GRACE_MS = 2_000;
const MAX_TIMEOUT_S = 24 * 60 * 60;

export type ShellConfig = ReturnType<typeof getShellConfig>;

export interface SessionContext {
  cwd?: string;
  sessionManager?: { getSessionId(): string; getSessionFile(): string | undefined };
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

const SESSION_VARIABLES = ["PI_SESSION_ID", "PI_SESSION_FILE", "PI_PROVIDER", "PI_MODEL", "PI_REASONING_LEVEL"];

/** process.env with Pi's bin directory on PATH, as Pi's own bash tool exposes it. */
function shellEnv(): NodeJS.ProcessEnv {
  const binDir = join(getAgentDir(), "bin");
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") ?? "PATH";
  const currentPath = process.env[pathKey] ?? "";
  const entries = currentPath.split(delimiter).filter(Boolean);
  return {
    ...process.env,
    [pathKey]: entries.includes(binDir) ? currentPath : [binDir, currentPath].filter(Boolean).join(delimiter),
  };
}

/**
 * Match Pi's bash: expose this session's state, never that of a parent Pi session.
 * Everything else in the environment is inherited.
 */
export function sessionEnv(ctx: SessionContext | undefined, base: NodeJS.ProcessEnv = shellEnv()): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const name of SESSION_VARIABLES) delete env[name];
  if (ctx?.sessionManager) {
    env.PI_SESSION_ID = ctx.sessionManager.getSessionId();
    const sessionFile = ctx.sessionManager.getSessionFile();
    if (sessionFile) env.PI_SESSION_FILE = sessionFile;
    if (ctx.model) {
      env.PI_PROVIDER = ctx.model.provider;
      env.PI_MODEL = ctx.model.id;
    }
    if (ctx.thinkingLevel) env.PI_REASONING_LEVEL = ctx.thinkingLevel;
  }
  return env;
}

/** Pids in process group `pgid`: /proc on Linux, `ps` elsewhere. */
export function groupMembers(pgid: number): number[] {
  if (existsSync("/proc/self/stat")) {
    const pids: number[] = [];
    for (const entry of readdirSync("/proc")) {
      if (!/^\d+$/.test(entry)) continue;
      try {
        const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
        const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
        if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
      } catch {}
    }
    return pids;
  }
  const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8", timeout: 5_000 });
  return (ps.stdout || "")
    .split("\n")
    .map((line) => line.trim().split(/\s+/).map(Number))
    .filter(([pid, group]) => group === pgid && pid > 0)
    .map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands
 * with SIGINT ignored, and an ignored signal survives exec. Linux reads the mask; elsewhere
 * there is no portable way to ask, so the answer is false and the group is stopped as a whole.
 */
export function isBackgroundJob(pid: number): boolean {
  try {
    const status = readFileSync(`/proc/${pid}/status`, "utf8");
    const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
    return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
  } catch {
    return false;
  }
}

const signal = (pid: number, sig: NodeJS.Signals): void => {
  try {
    process.kill(pid, sig);
  } catch {}
};

/**
 * Stop the foreground part of a command: SIGINT goes to the group, which most background jobs
 * ignore (node does not), then only what is left of the foreground gets SIGKILL.
 */
export async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
  signal(-pgid, "SIGINT");
  const deadline = Date.now() + KILL_GRACE_MS;
  while (!exited() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 50));
  for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
  signal(pgid, "SIGKILL");
}

/** Windows has no process groups or SIGINT: stop the whole tree, background jobs included. */
const killTree = (pid: number): void => {
  spawn(join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/F", "/T", "/PID", String(pid)], {
    stdio: "ignore",
    windowsHide: true,
  }).once("error", () => {});
};

export interface ShellRun {
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  aborted: boolean;
  seconds: number;
  /** File holding everything the command wrote, including what background jobs append later. */
  outputFile: string;
  /** Bytes in `outputFile` at the moment the command finished. */
  size: number;
}

export interface RunShellOptions {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  outputDir: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  shellConfig?: ShellConfig;
}

let runCounter = 0;

export async function runShell(options: RunShellOptions): Promise<ShellRun> {
  const { command, cwd, timeoutSeconds, outputDir, env, signal: abortSignal } = options;
  const timeoutS = Math.min(timeoutSeconds, MAX_TIMEOUT_S);
  mkdirSync(outputDir, { recursive: true });

  const outputFile = join(outputDir, `run-${process.pid}-${++runCounter}.log`);
  const fd = openSync(outputFile, "w");
  const started = Date.now();
  const { shell, args, commandTransport } = options.shellConfig ?? getShellConfig();
  const viaStdin = commandTransport === "stdin"; // the legacy WSL bash.exe launcher mangles -c quoting
  const child = spawn(shell, viaStdin ? args : [...args, command], {
    cwd,
    detached: !WIN,
    windowsHide: true,
    stdio: [viaStdin ? "pipe" : "ignore", fd, fd],
    env,
  });
  closeSync(fd);
  if (viaStdin) child.stdin?.on("error", () => {}).end(command);

  let exited = false;
  let timedOut = false;
  let aborted = false;
  const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code, sig) => {
      exited = true;
      resolve({ code, sig });
    });
  });

  const pgid = child.pid as number;
  const timer = setTimeout(() => {
    timedOut = true;
    if (WIN) killTree(pgid);
    else void stopForeground(pgid, () => exited);
  }, timeoutS * 1000);

  const onAbort = (): void => {
    aborted = true;
    if (WIN) killTree(pgid);
    else signal(-pgid, "SIGKILL");
  };
  abortSignal?.addEventListener("abort", onAbort, { once: true });
  if (abortSignal?.aborted) onAbort();

  try {
    const { code, sig } = await done;
    const size = statSync(outputFile).size;
    return {
      exitCode: code,
      signal: sig,
      timedOut,
      aborted,
      seconds: (Date.now() - started) / 1000,
      outputFile,
      size,
    };
  } finally {
    clearTimeout(timer);
    abortSignal?.removeEventListener("abort", onAbort);
  }
}
