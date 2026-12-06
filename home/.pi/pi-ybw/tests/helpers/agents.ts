/**
 * The prompt files as the dotfiles repo keeps them, in `home/.pi/agent/agents`
 * (bootstrap deploys them to `~/.pi/agent/agents`). Tests that make their own
 * agent dir copy them in, as a deployed agent dir would have them.
 */
import { cpSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

export const SOURCE_AGENTS_DIR = fileURLToPath(new URL("../../../agent/agents/", import.meta.url));

/** Copy the repo's prompt files into `agentDir/agents`. */
export function installAgents(agentDir: string): string {
  const target = join(agentDir, "agents");
  cpSync(SOURCE_AGENTS_DIR, target, { recursive: true });
  return target;
}
