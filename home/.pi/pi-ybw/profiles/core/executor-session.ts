/**
 * Build the executor's Pi session from inside the coordinator's extension:
 * in memory, no extensions, skills, prompt templates, themes, or context
 * files, and the coordinator's own model runtime so custom providers and auth
 * carry over.
 */
import {
  createAgentSession, DefaultResourceLoader, getAgentDir, SessionManager, SettingsManager, type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { ExecutorSession, SessionFactory } from "./executor-runtime.ts";

export function piSessionFactory(ctx: Pick<ExtensionContext, "modelRegistry">): SessionFactory {
  return {
    async create(request) {
      const agentDir = getAgentDir();
      // In memory: the user's settings file never changes, and no
      // extension, package, or project setting reaches the executor.
      const settingsManager = SettingsManager.inMemory();
      const loader = new DefaultResourceLoader({
        cwd: request.cwd, agentDir, settingsManager,
        noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
        systemPrompt: request.systemPrompt,
      });
      await loader.reload();
      // The registry facade wraps the runtime that holds every provider,
      // including ones extensions registered; a fresh runtime would miss them.
      const runtime = (ctx.modelRegistry as unknown as { runtime?: unknown }).runtime;
      const { session } = await createAgentSession({
        cwd: request.cwd, agentDir, model: request.role.model, thinkingLevel: request.role.thinking,
        tools: request.tools, resourceLoader: loader, sessionManager: SessionManager.inMemory(request.cwd), settingsManager,
        ...(runtime ? { modelRuntime: runtime as never } : {}),
      });
      await session.bindExtensions({});
      return session as unknown as ExecutorSession;
    },
  };
}
