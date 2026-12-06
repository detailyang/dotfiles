/**
 * Build the executor's Pi session from inside the coordinator's extension: no
 * extensions, skills, prompt templates, themes, or context files, and the
 * coordinator's own model runtime so custom providers and auth carry over.
 *
 * The conversation is saved to a session file, as pi-subagents does, unless
 * `persistSession` is off: the file sits in the coordinator's own session
 * directory, its header names the coordinator's session as its parent, and it
 * outlives this process so `/executors` can reopen it and `resume` continue it.
 */
import { existsSync } from "node:fs";
import {
  createAgentSession, createBashToolDefinition, createCodemodeExtension, createEditToolDefinition, createReadToolDefinition, createWriteToolDefinition,
  DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ExecutorSession, SessionFactory, SessionRequest } from "./executor-runtime.ts";

type FactoryContext = Pick<ExtensionContext, "modelRegistry"> & {
  sessionManager?: { getSessionFile?(): string | undefined; getSessionDir?(): string };
};

/** The SessionManager statics the factory uses; tests pass fakes. */
export interface SessionManagers<M> {
  create(cwd: string, sessionDir?: string, options?: { parentSession?: string }): M;
  open(path: string, sessionDir?: string): M;
  forkFrom(sourcePath: string, targetCwd: string, sessionDir?: string, options?: { parentSession?: string }): M;
  inMemory(cwd?: string): M;
}

type Opened = { getHeader(): { parentSession?: string } | null; getCwd(): string };

/**
 * Where an executor session lives: the coordinator's session directory, so a
 * pi-orchestrator session and its executors stay together.
 */
export function executorSessionDir(ctx: FactoryContext): string | undefined {
  return process.env.PI_CODING_AGENT_SESSION_DIR || ctx.sessionManager?.getSessionDir?.() || undefined;
}

/**
 * Pick the session manager, as pi-subagents' agent-runner does. A resume of a
 * conversation another coordinator owns forks it, so two histories never
 * interleave in one file; a header with no parent opens in place.
 */
export function chooseSessionManager<M>(
  managers: SessionManagers<M>, request: Pick<SessionRequest, "cwd" | "persistSession" | "resumeSessionFile">,
  parentSession: string | undefined, sessionDir: string | undefined,
): M {
  if (request.resumeSessionFile) {
    const opened = managers.open(request.resumeSessionFile, sessionDir);
    const owner = (opened as unknown as Opened).getHeader()?.parentSession;
    if (owner === undefined || owner === parentSession) return opened;
    return managers.forkFrom(request.resumeSessionFile, (opened as unknown as Opened).getCwd(), sessionDir, { parentSession });
  }
  if (request.persistSession) return managers.create(request.cwd, sessionDir, { parentSession });
  return managers.inMemory(request.cwd);
}

export function piSessionFactory(ctx: FactoryContext): SessionFactory {
  return {
    async create(request) {
      if (request.resumeSessionFile && !existsSync(request.resumeSessionFile)) {
        throw new Error(`the saved conversation ${request.resumeSessionFile} no longer exists`);
      }
      const agentDir = getAgentDir();
      // In memory: the user's settings file never changes, and no user
      // extension, package, or project setting reaches the executor. When
      // `codemode` is enabled, only Pi's built-in codemode extension factory
      // is attached, and its nested tools stay restricted to `request.tools`.
      const settingsManager = SettingsManager.inMemory();
      const enableCodemode = Boolean(request.codemode || request.tools.includes("codemode"));
      const loader = new DefaultResourceLoader({
        cwd: request.cwd, agentDir, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        ...(enableCodemode ? { extensionFactories: [createCodemodeExtension()] } : {}),
        systemPrompt: request.systemPrompt,
      });
      await loader.reload();
      // A bare programmatic context has no session file; the executor still persists.
      const parentSession = ctx.sessionManager?.getSessionFile?.();
      const sessionManager = chooseSessionManager(SessionManager, request, parentSession, executorSessionDir(ctx));
      // The registry facade wraps the runtime that holds every provider,
      // including ones extensions registered; a fresh runtime would miss them.
      const runtime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
      const { session } = await createAgentSession({
        cwd: request.cwd, agentDir, model: request.role.model, thinkingLevel: request.role.thinking,
        tools: request.tools, resourceLoader: loader, sessionManager, settingsManager,
        ...(runtime ? { modelRuntime: runtime as never } : {}),
      });
      await session.bindExtensions({});
      return session as unknown as ExecutorSession;
    },
  };
}

/**
 * A finished conversation, read back from its file for the read-only viewer.
 * It never prompts, so it needs no model, tools, or runtime.
 */
export function savedConversation(file: string): ExecutorSession & {
  extensionRunner: { resolveToolRenderers(name: string, base: () => unknown): unknown };
  getToolDefinition(name: string): unknown;
} {
  const manager = SessionManager.open(file);
  const messages = manager.buildSessionContext().messages;
  // The executor's own tools, for Pi's renderers in the viewer: bash boxes,
  // read line numbers, edit diffs, as in a live conversation.
  const cwd = manager.getCwd();
  const tools: Record<string, unknown> = {
    read: createReadToolDefinition(cwd), bash: createBashToolDefinition(cwd),
    edit: createEditToolDefinition(cwd), write: createWriteToolDefinition(cwd),
  };
  return {
    messages, sessionFile: file, sessionId: manager.getSessionId(),
    extensionRunner: { resolveToolRenderers: (_name: string, base: () => unknown) => base() },
    getToolDefinition: (name: string) => tools[name],
    subscribe: () => () => {},
    prompt: async () => { throw new Error("a saved conversation is read-only"); },
    steer: async () => undefined,
    abort: async () => {},
    dispose() {},
  };
}
