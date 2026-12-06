/**
 * The prompt files as the dotfiles repo keeps them, in `home/.pi/agent/profiles`
 * (bootstrap deploys them to `~/.pi/agent/profiles`). Tests that make their own
 * agent dir copy them in, as a deployed agent dir would have them.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_PROFILES_DIR = fileURLToPath(new URL("../../../agent/profiles/", import.meta.url));

/** Copy the repo's prompt files into `agentDir/profiles`. */
export function installPrompts(agentDir: string): string {
  const target = join(agentDir, "profiles");
  cpSync(SOURCE_PROFILES_DIR, target, { recursive: true });
  return target;
}
