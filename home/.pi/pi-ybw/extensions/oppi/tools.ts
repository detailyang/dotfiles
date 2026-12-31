/**
 * Pi's four tools, rebuilt from the Harness Leaderboard findings: a default timeout, output
 * that cannot block the call, background jobs that survive it, both ends of a long result,
 * named images, and an edit result that shows what changed.
 */

import { copyFileSync, existsSync, unlinkSync } from "node:fs";
import {
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  getShellConfig,
  SettingsManager,
  type ExtensionToolContext,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import { alias, PATH_ALIASES, requireArgs, TEXT_ALIASES } from "./arguments.ts";
import { countLines, readHead, shapeOutput } from "./output.ts";
import { MAX_TIMEOUT_SECONDS, type OppiSettings } from "./settings.ts";
import { runShell, sessionEnv, type ShellConfig } from "./shell.ts";

const EDIT_SNIPPET_CHARS = 3_000;
/** Budget for `structuredContent.output`, matching Pi's own bash tool. */
const STRUCTURED_OUTPUT_MAX_BYTES = 1024 * 1024;

function formatSeconds(seconds: number): string {
  return seconds < 60 ? `${seconds.toFixed(1)}s` : `${Math.floor(seconds / 60)}m${String(Math.round(seconds % 60)).padStart(2, "0")}s`;
}

const shellConfigs = new Map<string, ShellConfig>();

/** The shell Pi resolves for this directory, so a `shellPath` setting still applies. */
function shellConfigFor(cwd: string): ShellConfig {
  const cached = shellConfigs.get(cwd);
  if (cached) return cached;
  let configured: string | undefined;
  try {
    configured = SettingsManager.create(cwd).getShellPath();
  } catch {}
  const config = getShellConfig(configured);
  shellConfigs.set(cwd, config);
  return config;
}

interface BaseDefinitions {
  read: ReturnType<typeof createReadToolDefinition>;
  edit: ReturnType<typeof createEditToolDefinition>;
  write: ReturnType<typeof createWriteToolDefinition>;
}

const baseDefinitions = new Map<string, BaseDefinitions>();

/** Pi's own tool implementations, keyed by the directory the call runs in. */
function baseFor(cwd: string): BaseDefinitions {
  const cached = baseDefinitions.get(cwd);
  if (cached) return cached;
  const created: BaseDefinitions = {
    read: createReadToolDefinition(cwd),
    edit: createEditToolDefinition(cwd),
    write: createWriteToolDefinition(cwd),
  };
  baseDefinitions.set(cwd, created);
  return created;
}

export interface BashDetails {
  exitCode: number | null;
  timedOut: boolean;
  seconds: number;
  fullOutputPath?: string;
}

function bashTool(settings: OppiSettings): ToolDefinition<any, BashDetails> {
  const schema = Type.Object({
    command: Type.String({ description: "Bash command to run" }),
    timeout: Type.Optional(
      Type.Number({ description: `Seconds before the command is stopped (default ${settings.bashTimeoutSeconds})` }),
    ),
  });

  const outputSchema = Type.Object({
    output: Type.String(),
    truncated: Type.Boolean(),
    full_output_path: Type.Optional(Type.String()),
    exit_code: Type.Number(),
    wall_time_seconds: Type.Number(),
  });

  return {
    name: "bash",
    label: "bash",
    outputSchema,
    description:
      `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. ` +
      `Stopped after ${settings.bashTimeoutSeconds}s unless timeout is set; most background jobs (cmd > log 2>&1 &) keep running. ` +
      `Output over ${settings.maxOutputChars} chars keeps the start and the end, and the full output is saved to a file.`,
    promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
    promptGuidelines: [
      "You can inspect PI_* environment variables for current model and session details.",
      `A command stops after ${settings.bashTimeoutSeconds}s unless you pass a larger timeout; start servers and long jobs in the background.`,
    ],
    parameters: schema,
    prepareArguments: (args: unknown) => {
      const out = alias(args, {
        cmd: "command",
        script: "command",
        timeout_seconds: "timeout",
        timeoutSeconds: "timeout",
        timeout_sec: "timeout",
      }) as Record<string, unknown>;
      if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
      return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
    },
    async execute(
      _toolCallId: string,
      params: { command: string; timeout?: number },
      signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: ExtensionToolContext,
    ) {
      const requested = params.timeout;
      if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
        throw new Error(
          `Invalid timeout ${requested}: give a positive number of seconds (default ${settings.bashTimeoutSeconds}, max ${MAX_TIMEOUT_SECONDS}).`,
        );
      }
      const timeoutSeconds = Math.min(requested ?? settings.bashTimeoutSeconds, MAX_TIMEOUT_SECONDS);
      const cwd = ctx?.cwd || process.cwd();
      if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);

      const run = await runShell({
        command: params.command,
        cwd,
        timeoutSeconds,
        outputDir: settings.outputDir,
        env: sessionEnv(ctx),
        signal,
        shellConfig: shellConfigFor(cwd),
      });

      const candidate = run.size > settings.maxOutputChars ? run.outputFile.replace(/\.log$/, ".full.log") : undefined;
      const shaped = shapeOutput(run.outputFile, settings.maxOutputChars, candidate);
      const structured = readHead(run.outputFile, STRUCTURED_OUTPUT_MAX_BYTES);
      const fullPath = shaped.truncated ? candidate : undefined;
      if (fullPath) copyFileSync(run.outputFile, fullPath); // a snapshot: background jobs may still append to the original
      try {
        unlinkSync(run.outputFile);
      } catch {}

      const output = shaped.text;
      const notes: string[] = [];
      if (run.aborted) notes.push("[command aborted]");
      else if (run.timedOut) {
        notes.push(
          `[timed out after ${formatSeconds(timeoutSeconds)}: the command was stopped; background jobs it started may have stopped too, so check any you need. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
        );
      } else if (run.exitCode !== 0) {
        notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
      }
      if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);

      const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
      const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
      return {
        content: [{ type: "text" as const, text }],
        details: { exitCode: run.exitCode, timedOut: run.timedOut, seconds: run.seconds, fullOutputPath: fullPath },
        structuredContent: {
          output: structured.text,
          truncated: structured.truncated,
          ...(fullPath ? { full_output_path: fullPath } : {}),
          exit_code: run.exitCode ?? 128,
          wall_time_seconds: run.seconds,
        },
        isError: run.aborted || run.timedOut || run.exitCode !== 0,
      };
    },
  };
}

function readTool() {
  const template = createReadToolDefinition(process.cwd());
  return {
    ...template,
    description:
      "Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
    prepareArguments: (args: unknown) =>
      requireArgs(
        "read",
        alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }),
        { path: "string", offset: "first line, 1-based", limit: "number of lines" },
        ["path"],
      ) as any,
    async execute(
      toolCallId: string,
      params: any,
      signal: AbortSignal | undefined,
      onUpdate: any,
      ctx: ExtensionToolContext,
    ) {
      const base = baseFor(ctx?.cwd || process.cwd()).read;
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      const content = result.content.map((block) =>
        block.type === "text" && block.text.startsWith("Read image file [")
          ? { ...block, text: block.text.replace(/^Read image file \[/, `Image ${params.path} [`) }
          : block,
      );
      return { ...result, content };
    },
  };
}

function editTool() {
  const template = createEditToolDefinition(process.cwd());
  return {
    ...template,
    description:
      "Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
    prepareArguments: (args: unknown) => {
      let out = alias(args, PATH_ALIASES) as Record<string, unknown>;
      if (Array.isArray(out?.edits)) out = { ...out, edits: out.edits.map((edit) => alias(edit, TEXT_ALIASES)) };
      return requireArgs("edit", out, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]) as any;
    },
    async execute(
      toolCallId: string,
      params: any,
      signal: AbortSignal | undefined,
      onUpdate: any,
      ctx: ExtensionToolContext,
    ) {
      const base = baseFor(ctx?.cwd || process.cwd()).edit;
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      const diff: string = result.details?.diff ?? "";
      const snippet =
        diff.length > EDIT_SNIPPET_CHARS
          ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]`
          : diff;
      const replacements = params.edits?.length ?? 1;
      return {
        ...result,
        content: [
          {
            type: "text" as const,
            text: `Edited ${params.path} (${replacements} replacement${replacements === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet ? `\n${snippet}` : ""}`,
          },
        ],
      };
    },
  };
}

function writeTool() {
  const template = createWriteToolDefinition(process.cwd());
  return {
    ...template,
    prepareArguments: (args: unknown) =>
      requireArgs(
        "write",
        alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }),
        { path: "string", content: "string" },
        ["path", "content"],
      ) as any,
    async execute(
      toolCallId: string,
      params: any,
      signal: AbortSignal | undefined,
      onUpdate: any,
      ctx: ExtensionToolContext,
    ) {
      const base = baseFor(ctx?.cwd || process.cwd()).write;
      const result = await base.execute(toolCallId, params, signal, onUpdate, ctx);
      const content: string = params.content ?? "";
      const lines = countLines(content);
      return {
        ...result,
        content: [
          {
            type: "text" as const,
            text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).`,
          },
        ],
      };
    },
  };
}

export function createTools(settings: OppiSettings) {
  return { bash: bashTool(settings), read: readTool(), edit: editTool(), write: writeTool() };
}
