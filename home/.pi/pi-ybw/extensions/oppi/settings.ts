/**
 * Environment settings for the oppi tools.
 *
 * OPPI_BASH_TIMEOUT        default seconds before a bash call is stopped (300)
 * OPPI_MAX_OUTPUT_CHARS    model-facing output budget for one bash call (12000)
 * OPPI_OUTPUT_DIR          where full outputs are saved ($TMPDIR/oppi-output)
 * OPPI_TOOLS               off disables every tool replacement (on)
 * OPPI_PROMPT              off | append | full (off)
 */

import { tmpdir } from "node:os";
import { join } from "node:path";

/** How the extension changes Pi's system prompt. */
export type PromptMode = "off" | "append" | "full";

export interface OppiSettings {
  /** Seconds before a bash call is stopped unless the call passes `timeout`. */
  bashTimeoutSeconds: number;
  /** Model-facing character budget for one bash call, before any truncation marker. */
  maxOutputChars: number;
  /** Directory for per-run logs and saved full outputs. */
  outputDir: string;
  /** Replace Pi's bash, read, edit, and write tools. */
  tools: boolean;
  /** `off` keeps Pi's prompt, `append` adds the operating rules, `full` replaces it. */
  prompt: PromptMode;
}

export const MAX_TIMEOUT_SECONDS = 24 * 60 * 60;
export const DEFAULT_BASH_TIMEOUT_SECONDS = 300;
export const DEFAULT_MAX_OUTPUT_CHARS = 12_000;

function positiveNumber(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function flag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === "") return fallback;
  return !/^(0|off|false|no)$/i.test(raw.trim());
}

function promptMode(raw: string | undefined): PromptMode {
  const value = (raw ?? "").trim().toLowerCase();
  if (value === "full" || value === "replace") return "full";
  if (value === "append" || value === "on" || value === "1" || value === "true") return "append";
  return "off";
}

export function readSettings(env: NodeJS.ProcessEnv = process.env): OppiSettings {
  return {
    bashTimeoutSeconds: Math.min(
      Math.floor(positiveNumber(env.OPPI_BASH_TIMEOUT, DEFAULT_BASH_TIMEOUT_SECONDS)),
      MAX_TIMEOUT_SECONDS,
    ),
    maxOutputChars: Math.floor(positiveNumber(env.OPPI_MAX_OUTPUT_CHARS, DEFAULT_MAX_OUTPUT_CHARS)),
    outputDir: env.OPPI_OUTPUT_DIR?.trim() || join(tmpdir(), "oppi-output"),
    tools: flag(env.OPPI_TOOLS, true),
    prompt: promptMode(env.OPPI_PROMPT),
  };
}
