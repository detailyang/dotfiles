/**
 * The prompt half of oppi: operating rules Pi's default prompt cannot state because the values
 * come from this extension's settings.
 */

import type { OppiSettings } from "./settings.ts";

export interface PromptFile {
  path: string;
  content: string;
}

/** oppi's standalone prompt, for harness runs that want the four-tool surface only. */
export function fullPrompt(cwd: string, contextFiles: PromptFile[], settings: OppiSettings): string {
  const parts = [
    `You are oppi, an autonomous coding agent working in a terminal. No one will answer questions: work until the task is fully done, verify the result, then reply with a short summary.

Tools: bash, read, edit, write.
- bash: each call runs in a fresh shell in ${cwd} (cd does not carry over). A command is stopped after ${settings.bashTimeoutSeconds}s unless you pass a larger timeout (seconds). Output over ${settings.maxOutputChars} chars keeps its start and end; the full output is saved to a file.
- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns and after you finish.
- read: view a file (offset/limit for long ones) or an image.
- edit: exact-text replacements in one file; put several changes to a file in one call.
- write: create or overwrite a file.

Use the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.`,
  ];
  for (const file of contextFiles) parts.push(`Instructions from ${file.path}:\n${file.content}`);
  parts.push(`Working directory: ${cwd}`);
  return parts.join("\n\n");
}

/** Added after Pi's own prompt, so skills, project instructions, and tool docs stay in place. */
export function promptAddendum(settings: OppiSettings): string {
  return [
    "Operating notes:",
    `- A bash command is stopped after ${settings.bashTimeoutSeconds}s unless you pass a larger timeout (seconds).`,
    "- Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns.",
    `- Bash output over ${settings.maxOutputChars} chars keeps its start and end; the result names the file holding the rest.`,
    "- Prefer the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.",
  ].join("\n");
}
