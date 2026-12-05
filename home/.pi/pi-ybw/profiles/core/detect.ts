/**
 * Zero-config verification: read the project's own manifest for its test and
 * typecheck commands, so nobody has to copy `npm test` or `make check` into a
 * config file per repository.
 *
 * These are commands the project itself declares, which is why detection only
 * happens for a trusted project: a cloned repository is executable content.
 * Explicit configuration still wins, and can add anything detection misses.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckCommand } from "./config.ts";

/** Lockfile → package manager; the first match wins, npm is the fallback. */
const PACKAGE_MANAGERS: ReadonlyArray<readonly [string, string]> = [
  ["bun.lockb", "bun"], ["bun.lock", "bun"], ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"], ["package-lock.json", "npm"],
];
/** Script names worth running as verification, in report order. */
const PACKAGE_SCRIPTS = ["test", "typecheck", "lint"] as const;
/** Makefile targets, when no package.json script claims the same id. */
const MAKE_TARGETS = ["test", "check"] as const;

function readText(path: string): string | undefined {
  try {
    return existsSync(path) ? readFileSync(path, "utf8") : undefined;
  } catch {
    return undefined;
  }
}

function readScripts(cwd: string): Record<string, unknown> | undefined {
  const raw = readText(join(cwd, "package.json"));
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(raw) as { scripts?: unknown };
    return parsed.scripts && typeof parsed.scripts === "object" ? (parsed.scripts as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export function detectChecks(cwd: string): Record<string, CheckCommand> {
  const checks: Record<string, CheckCommand> = {};
  const scripts = readScripts(cwd);
  if (scripts) {
    const manager = PACKAGE_MANAGERS.find(([file]) => existsSync(join(cwd, file)))?.[1] ?? "npm";
    for (const id of PACKAGE_SCRIPTS) {
      const script = scripts[id];
      if (typeof script === "string" && script.trim()) checks[id] = { argv: [manager, "run", id] };
    }
  }
  const makefile = readText(join(cwd, "Makefile")) ?? readText(join(cwd, "makefile"));
  if (makefile) {
    for (const id of MAKE_TARGETS) {
      if (checks[id]) continue;
      // A target starts at the beginning of a line, optionally with variables.
      if (new RegExp(`^${id}\\s*(?::[^=]|::)`, "m").test(makefile)) checks[id] = { argv: ["make", id] };
    }
  }
  if (existsSync(join(cwd, "Cargo.toml"))) checks.test ??= { argv: ["cargo", "test"] };
  if (existsSync(join(cwd, "go.mod"))) checks.test ??= { argv: ["go", "test", "./..."] };
  return checks;
}
