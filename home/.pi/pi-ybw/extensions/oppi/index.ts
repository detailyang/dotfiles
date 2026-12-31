/**
 * oppi: Pi's four tools rebuilt from the Harness Leaderboard trajectory findings.
 *
 * A maintained fork of https://github.com/huggingface/oppi; see ATTRIBUTION.md. The tools keep
 * Pi's own implementations for read, edit, and write, and replace the bash tool outright so a
 * command cannot block the call and a timeout stops only the foreground.
 *
 * Settings: OPPI_BASH_TIMEOUT, OPPI_MAX_OUTPUT_CHARS, OPPI_OUTPUT_DIR, OPPI_TOOLS, OPPI_PROMPT.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { fullPrompt, promptAddendum } from "./prompt.ts";
import { readSettings } from "./settings.ts";
import { createTools } from "./tools.ts";

export default function oppi(pi: ExtensionAPI): void {
  const settings = readSettings();

  if (settings.tools) {
    const tools = createTools(settings);
    pi.registerTool(tools.bash);
    pi.registerTool(tools.read);
    pi.registerTool(tools.edit);
    pi.registerTool(tools.write);
  }

  if (settings.prompt === "off") return;
  pi.on("before_agent_start", (event) => {
    if (settings.prompt === "full") {
      const options = event.systemPromptOptions;
      return { systemPrompt: fullPrompt(options.cwd, options.contextFiles, settings) };
    }
    return { systemPrompt: `${event.systemPrompt}\n\n${promptAddendum(settings)}` };
  });
}
