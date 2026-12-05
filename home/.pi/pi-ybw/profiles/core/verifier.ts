/**
 * Run trusted verification commands by id. The model only picks ids; the argv
 * comes from user configuration and runs without a shell, so a read-only
 * coordinator cannot smuggle a command through verification.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { CheckCommand } from "./config.ts";

export interface CheckResult {
  id: string;
  argv: string[];
  exitCode: number | null;
  signal?: string;
  timedOut: boolean;
  cancelled: boolean;
  /** Spawn failure, such as a missing executable. */
  error?: string;
  outputTail: string;
  durationMs: number;
}

export interface RunCheckOptions {
  cwd: string;
  timeoutMs: number;
  maxOutputChars: number;
  signal?: AbortSignal;
  killGraceMs?: number;
}

export function checkPassed(check: CheckResult): boolean {
  return check.exitCode === 0 && !check.timedOut && !check.cancelled && !check.error;
}

function terminate(child: ChildProcess, signal: "SIGTERM" | "SIGKILL"): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    spawnSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/T", "/F", "/PID", String(child.pid)], { stdio: "ignore", windowsHide: true, timeout: 5_000 });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try { child.kill(signal); } catch { /* Already gone. */ }
  }
}

const live = new Set<ChildProcess>();
let exitHookInstalled = false;

function track(child: ChildProcess): void {
  live.add(child);
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  // Detached groups survive their parent; retire them when Pi exits.
  process.once("exit", () => { for (const running of live) terminate(running, "SIGKILL"); });
}

export function liveCheckCount(): number {
  return live.size;
}

/** Keep only the tail: test runners and compilers print the failure and summary last. */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  return `… (${text.length - max} earlier chars omitted)\n${text.slice(-max)}`;
}

export function runCheck(id: string, command: CheckCommand, options: RunCheckOptions): Promise<CheckResult> {
  const started = Date.now();
  const argv = command.argv;
  const base = { id, argv, timedOut: false, cancelled: false };
  if (options.signal?.aborted) {
    return Promise.resolve({ ...base, exitCode: null, cancelled: true, outputTail: "", durationMs: 0 });
  }
  return new Promise((resolve) => {
    let output = "";
    const keep = Math.max(options.maxOutputChars * 2, 16_384);
    const decoders = [new StringDecoder("utf8"), new StringDecoder("utf8")];
    const append = (text: string) => {
      output += text;
      if (output.length > keep * 2) output = output.slice(-keep);
    };
    let timedOut = false;
    let cancelled = false;
    let spawnError: string | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    let child: ChildProcess;
    try {
      child = spawn(argv[0]!, argv.slice(1), {
        cwd: options.cwd, shell: false, detached: process.platform !== "win32",
        stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
        env: { ...process.env, CI: process.env.CI ?? "1" },
      });
    } catch (error) {
      resolve({ ...base, exitCode: null, error: String(error), outputTail: "", durationMs: Date.now() - started });
      return;
    }
    track(child);
    const stop = () => {
      if (killTimer) return;
      terminate(child, "SIGTERM");
      killTimer = setTimeout(() => terminate(child, "SIGKILL"), options.killGraceMs ?? 2_000);
    };
    const timer = setTimeout(() => { timedOut = true; stop(); }, command.timeoutMs ?? options.timeoutMs);
    const onAbort = () => { cancelled = true; stop(); };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout?.on("data", (chunk: Buffer) => append(decoders[0]!.write(chunk)));
    child.stderr?.on("data", (chunk: Buffer) => append(decoders[1]!.write(chunk)));
    child.on("error", (error) => { spawnError = error.message; });
    child.on("close", (code, signal) => {
      live.delete(child);
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      // The leader can exit before its children; retire the whole group.
      if (killTimer || timedOut || cancelled) terminate(child, "SIGKILL");
      clearTimeout(killTimer);
      append(decoders[0]!.end() + decoders[1]!.end());
      resolve({
        ...base, exitCode: code, ...(signal ? { signal } : {}), timedOut, cancelled,
        ...(spawnError ? { error: spawnError } : {}),
        outputTail: tail(output.trim(), options.maxOutputChars),
        durationMs: Date.now() - started,
      });
    });
  });
}

/** Run checks in order. Stop early only when cancelled. */
export async function runChecks(
  ids: readonly string[], commands: Record<string, CheckCommand>, options: RunCheckOptions,
  onProgress?: (check: CheckResult) => void,
): Promise<CheckResult[]> {
  const results: CheckResult[] = [];
  for (const id of ids) {
    const command = commands[id];
    if (!command) continue;
    const result = await runCheck(id, command, options);
    results.push(result);
    onProgress?.(result);
    if (result.cancelled) break;
  }
  return results;
}

/** Optional context: a short `git status`, silently empty outside Git or on any failure. */
export function gitContext(cwd: string, maxChars = 2_000): string | undefined {
  try {
    const result = spawnSync("git", ["status", "--short", "--branch", "--untracked-files=normal"], {
      cwd, encoding: "utf8", timeout: 3_000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.status !== 0 || !result.stdout.trim()) return undefined;
    return tail(result.stdout.trim(), maxChars);
  } catch {
    return undefined;
  }
}
