/**
 * The profiles' prompts live in Pi's agent dir, `~/.pi/agent/profiles/<role>/agent.md`
 * (or under PI_CODING_AGENT_DIR): YAML frontmatter for the fields code reads,
 * the body for the role's own system prompt. The dotfiles repo keeps them in
 * `home/.pi/agent/profiles/`, and bootstrap deploys them. Never read from the cwd.
 *
 * Files are re-read when their mtime or size changes, so an edit takes effect
 * on the next turn without a restart.
 */
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";

export type AgentRole = "orchestrator" | "executor" | "advisor";
export const AGENT_ROLES: readonly AgentRole[] = ["orchestrator", "executor", "advisor"];

/** The prompt files' directory inside an agent dir. */
export function profilesDir(agentDir: string): string {
  return join(agentDir, "profiles");
}

/** The only `{{var}}` names a prompt may use. */
export const PROMPT_VARS = ["checks", "maxParallel", "maxCallsPerTurn", "workspace", "model"] as const;
export type PromptVar = typeof PROMPT_VARS[number];
export type PromptVars = Partial<Record<PromptVar, string | number>>;

const FIELDS = ["name", "description", "snippet", "wrapUp", "section"] as const;
export type AgentField = typeof FIELDS[number];
export type AgentFrontmatter = Partial<Record<AgentField, string>>;

export interface AgentPrompt {
  role: AgentRole;
  path: string;
  frontmatter: AgentFrontmatter;
  /** The role's own system prompt; empty when the file is missing or has none. */
  body: string;
  /** Why the file could not be used as written, for the startup warning. */
  problems: string[];
}

const VAR = /\{\{\s*([A-Za-z_][\w]*)\s*\}\}/g;
const KNOWN = new Set<string>(PROMPT_VARS);

/** Replace known variables that have a value; everything else stays verbatim. */
export function substitute(text: string, vars: PromptVars): string {
  return text.replace(VAR, (whole, name: string) => {
    const value = KNOWN.has(name) ? vars[name as PromptVar] : undefined;
    return value === undefined ? whole : String(value);
  });
}

/** Variable names in `text` that are not one of {@link PROMPT_VARS}. */
export function unknownVars(text: string): string[] {
  return [...new Set([...text.matchAll(VAR)].map((match) => match[1]!).filter((name) => !KNOWN.has(name)))];
}

/**
 * Put a tool's snippet into this turn's prompt options. Pi reads them before
 * `before_agent_start` handlers run, so a re-registered tool's new snippet
 * would otherwise show only from the next turn. Without a snippet the tool is
 * left out of the list, as Pi does.
 */
export function setSnippet(options: { toolSnippets?: Record<string, string> }, tool: string, snippet: string | undefined): void {
  const snippets = { ...(options.toolSnippets ?? {}) };
  if (snippet) snippets[tool] = snippet;
  else delete snippets[tool];
  options.toolSnippets = snippets;
}

export function agentPath(role: AgentRole, dir: string): string {
  return join(dir, role, "agent.md");
}

type Raw = Omit<AgentPrompt, "role">;

function readAgent(path: string): Raw {
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return { path, frontmatter: {}, body: "", problems: [code === "ENOENT" ? `prompt file missing: ${path}` : `prompt file unreadable: ${path} (${code ?? (error as Error).message})`] };
  }
  let parsed: { frontmatter: unknown; body: string };
  try {
    parsed = parseFrontmatter(content);
  } catch (error) {
    return { path, frontmatter: {}, body: "", problems: [`prompt file has invalid frontmatter: ${path} (${(error as Error).message.split("\n")[0]})`] };
  }
  const problems: string[] = [];
  const frontmatter: AgentFrontmatter = {};
  const raw = parsed.frontmatter;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    problems.push(`prompt file has invalid frontmatter: ${path} (expected key: value pairs)`);
  } else {
    for (const [key, value] of Object.entries(raw)) {
      if (!(FIELDS as readonly string[]).includes(key)) problems.push(`${path}: unknown frontmatter key "${key}" is ignored`);
      else if (typeof value !== "string") problems.push(`${path}: frontmatter "${key}" must be text; ignored`);
      else if (value.trim()) frontmatter[key as AgentField] = value.trim();
    }
  }
  const body = parsed.body.trim();
  if (!body) problems.push(`prompt file has an empty body: ${path}`);
  const texts = [body, ...Object.values(frontmatter)];
  for (const name of unknownVars(texts.join("\n"))) problems.push(`${path}: unknown variable {{${name}}} is left as written`);
  return { path, frontmatter, body, problems };
}

/** Reads and caches the three agent files; one per profile instance. */
export class PromptStore {
  private cache = new Map<string, { stamp: string; raw: Raw }>();
  readonly dir: string;

  constructor(dir: string) {
    this.dir = dir;
  }

  path(role: AgentRole): string {
    return agentPath(role, this.dir);
  }

  private raw(role: AgentRole): Raw {
    const path = this.path(role);
    let stamp = "missing";
    try {
      const stat = statSync(path);
      stamp = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      // readAgent reports the missing file.
    }
    const cached = this.cache.get(path);
    if (cached?.stamp === stamp) return cached.raw;
    const raw = readAgent(path);
    this.cache.set(path, { stamp, raw });
    return raw;
  }

  /** The role's prompt with `{{var}}` substituted; reloaded if the file changed. */
  load(role: AgentRole, vars: PromptVars = {}): AgentPrompt {
    const raw = this.raw(role);
    const frontmatter: AgentFrontmatter = {};
    for (const [key, value] of Object.entries(raw.frontmatter)) frontmatter[key as AgentField] = substitute(value, vars);
    return { role, path: raw.path, frontmatter, body: substitute(raw.body, vars), problems: raw.problems };
  }

  /**
   * The body a role needs to run, or why it cannot: the executor and advisor
   * refuse rather than run without instructions.
   */
  require(role: AgentRole, vars: PromptVars = {}): AgentPrompt | { error: string } {
    const prompt = this.load(role, vars);
    if (prompt.body) return prompt;
    return { error: prompt.problems.find((problem) => problem.startsWith("prompt file")) ?? `prompt file missing: ${prompt.path}` };
  }

  /** Startup warnings for these roles' files. */
  problems(roles: readonly AgentRole[]): string[] {
    return roles.flatMap((role) => this.raw(role).problems);
  }

  /** `/profile prompts`: every file's effective, substituted text. */
  describe(roles: readonly AgentRole[], vars: (role: AgentRole) => PromptVars): string {
    return roles.map((role) => {
      const prompt = this.load(role, vars(role));
      const lines = [`── ${role}: ${prompt.path}`];
      for (const key of FIELDS) if (prompt.frontmatter[key] && key !== "name") lines.push(`[${key}]`, prompt.frontmatter[key]!);
      lines.push("[body]", prompt.body || "(missing)");
      return lines.join("\n");
    }).join("\n\n");
  }
}
