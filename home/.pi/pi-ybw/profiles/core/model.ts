/**
 * Resolve a profile role (advisor, executor) to a model from the host's own
 * registry, so custom providers, model groups, and OAuth keep working.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { clampThinkingLevel, type Api, type Model } from "@earendil-works/pi-ai";
import { findModel, type ModelRef } from "./config.ts";

/** The part of `ctx.modelRegistry` a profile needs. */
export interface RoleRegistry {
  getAll(): readonly Model<Api>[];
  hasConfiguredAuth?(model: Model<Api>): boolean;
}

export type ResolvedRole = { model: Model<Api>; thinking: ThinkingLevel; ref: string };

export function modelKey(model: { provider: string; id: string } | undefined): string | undefined {
  return model ? `${model.provider}/${model.id}` : undefined;
}

/**
 * @param fallback used when the role has no configured model, e.g. the user's
 *   default model for the executor. Throws a message the model can relay.
 */
export function resolveRole(
  registry: RoleRegistry, role: string, ref: ModelRef | undefined, thinking: ThinkingLevel, fallback?: ModelRef,
): ResolvedRole {
  const wanted = ref ?? fallback;
  if (!wanted) throw new Error(`No ${role} model configured. Set it in ~/.pi/agent/profiles/config.json.`);
  const model = findModel(registry.getAll(), wanted);
  if (!model) throw new Error(`The ${role} model "${wanted}" is not in Pi's model registry. Check pi --list-models.`);
  if (registry.hasConfiguredAuth && !registry.hasConfiguredAuth(model)) {
    throw new Error(`The ${role} model "${wanted}" has no configured credentials.`);
  }
  const level = model.reasoning ? clampThinkingLevel(model, thinking) as ThinkingLevel : "off";
  return { model, thinking: level, ref: modelKey(model)! };
}

export function formatThinking(role: ResolvedRole): string {
  return role.model.reasoning ? role.thinking : "n/a";
}
