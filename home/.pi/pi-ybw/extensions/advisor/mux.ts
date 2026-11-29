import type { ExecResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { shellQuote } from "./bridge.ts";

const MUX_TIMEOUT_MS = 10_000;

/** A terminal multiplexer that can open the advisor pane beside the executor. */
export type MuxHost =
  | { provider: "herdr"; command: string; paneId: string }
  | { provider: "rex"; command: string; sessionId: string; blockId: string };

export type MuxPane = { provider: MuxHost["provider"]; id: string };

export function resolveMuxHost(env: NodeJS.ProcessEnv): MuxHost | { error: string } {
  const termProgram = env.TERM_PROGRAM?.toLowerCase();
  const rexSession = env.REX_SESSION?.trim();
  const rexBlock = env.REX_BLOCK?.trim();
  const rexBinDir = env.REX_BIN_DIR?.trim();
  const rex: MuxHost | undefined = rexSession && rexBlock
    ? { provider: "rex", command: rexBinDir ? `${rexBinDir}/rex` : "rex", sessionId: rexSession, blockId: rexBlock }
    : undefined;
  const herdrPane = env.HERDR_PANE_ID?.trim();
  const herdr: MuxHost | undefined = herdrPane
    ? { provider: "herdr", command: env.HERDR_BIN_PATH?.trim() || "herdr", paneId: herdrPane }
    : undefined;

  if (termProgram === "rex") return rex ?? { error: "Rex did not provide REX_SESSION and REX_BLOCK." };
  if (termProgram === "herdr") return herdr ?? { error: "Herdr did not provide HERDR_PANE_ID." };
  return herdr ?? rex ?? { error: "the advisor pane needs Herdr or Rex; this terminal is neither." };
}

function failure(result: ExecResult): string {
  for (const output of [result.stderr, result.stdout]) {
    try {
      const message = (JSON.parse(output) as { error?: { message?: unknown } }).error?.message;
      if (typeof message === "string" && message) return message;
    } catch {
      // Plain-text output is reported below.
    }
  }
  return result.stderr.trim() || result.stdout.trim() || `exit code ${result.code}`;
}

function parseObject(stdout: string): Record<string, unknown> {
  const value = JSON.parse(stdout) as unknown;
  if (!value || typeof value !== "object") throw new Error("response is not a JSON object");
  return value as Record<string, unknown>;
}

/**
 * Open a pane to the right of the executor and run `launchScript` in it.
 * `advisorShare` is the fraction of the width the advisor pane receives.
 */
export async function openPane(
  pi: ExtensionAPI,
  host: MuxHost,
  cwd: string,
  advisorShare: number,
  launchScript: string,
): Promise<MuxPane> {
  if (host.provider === "herdr") {
    // Herdr's --ratio sizes the pane being split, which stays on the left.
    const split = await pi.exec(host.command, [
      "pane", "split", host.paneId, "--direction", "right",
      "--ratio", (1 - advisorShare).toFixed(2), "--cwd", cwd, "--no-focus",
    ], { cwd, timeout: MUX_TIMEOUT_MS });
    if (split.code !== 0) throw new Error(`herdr pane split failed: ${failure(split)}`);
    const pane = (parseObject(split.stdout).result as { pane?: { pane_id?: unknown } } | undefined)?.pane;
    const id = pane?.pane_id;
    if (typeof id !== "string" || !id) throw new Error("herdr pane split returned no pane_id");

    // exec makes the pane close when the advisor exits. Quote the path: TMPDIR
    // may contain spaces.
    const run = await pi.exec(host.command, ["pane", "run", id, `exec ${shellQuote(launchScript)}`], { cwd, timeout: MUX_TIMEOUT_MS });
    if (run.code !== 0) {
      await closePane(pi, host, { provider: "herdr", id }, cwd);
      throw new Error(`herdr pane run failed: ${failure(run)}`);
    }
    return { provider: "herdr", id };
  }

  const split = await pi.exec(host.command, [
    "split", "-s", host.sessionId, "-b", host.blockId, "--split=right",
    "--ratio", String(Math.round(advisorShare * 100)), "-c", cwd, "--label", "Advisor",
    "--focus=false", "--json", "--", launchScript,
  ], { cwd, timeout: MUX_TIMEOUT_MS });
  if (split.code !== 0) throw new Error(`rex split failed: ${failure(split)}`);
  const blockIds = parseObject(split.stdout).block_ids;
  const id = Array.isArray(blockIds) ? blockIds[0] : undefined;
  if (typeof id !== "string" || !id) throw new Error("rex split returned no block_ids[0]");
  return { provider: "rex", id };
}

/** Close the pane. Rex closes a block when its command exits, so the caller also stops the advisor process. */
export async function closePane(pi: ExtensionAPI, host: MuxHost, pane: MuxPane, cwd: string): Promise<void> {
  if (host.provider !== "herdr" || pane.provider !== "herdr") return;
  try {
    await pi.exec(host.command, ["pane", "close", pane.id], { cwd, timeout: MUX_TIMEOUT_MS });
  } catch {
    // The pane is already gone or Herdr is unavailable; the process kill still applies.
  }
}
