/**
 * Compact Model Extension
 *
 * Runs Pi's context compaction on a configured model and thinking level
 * instead of the session model. Settings live in the global settings file:
 *
 *   "compaction": {
 *     "model": "provider/modelId",
 *     "thinkingLevel": "minimal|low|medium|high|xhigh|max"
 *   }
 *
 * Both are optional: without them, Pi compacts with the session model, and
 * thinking-level defaults to the session level. A configured model or level
 * that cannot be resolved stops compaction instead of silently ignoring it.
 *
 * This extension is the only owner of the `session_before_compact` result.
 * Extensions that add summary instructions, such as the loop, register a
 * supplier through `shared/compaction.ts`.
 */

import type { ThinkingLevel } from "@earendil-works/pi-ai";
import { compact, SettingsManager, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { collectCompactionInstructions } from "../shared/compaction.ts";

const THINKING_LEVELS: readonly ThinkingLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

type CompactModelSettings = {
	compaction?: {
		model?: unknown;
		thinkingLevel?: unknown;
	};
};

type CompactionDetails = {
	compactionModel?: string;
	compactionThinkingLevel?: string;
	readFiles: string[];
	modifiedFiles: string[];
};

export function parseCompactionModel(value: unknown): { provider: string; id: string } {
	if (typeof value !== "string") {
		throw new Error("Set compaction.model to provider/modelId in your global settings.json");
	}
	const slash = value.indexOf("/");
	if (slash < 1 || slash === value.length - 1) {
		throw new Error("Set compaction.model to provider/modelId in your global settings.json");
	}
	return { provider: value.slice(0, slash), id: value.slice(slash + 1) };
}

export function parseCompactionThinkingLevel(value: unknown): ThinkingLevel {
	if (typeof value !== "string" || !THINKING_LEVELS.includes(value as ThinkingLevel)) {
		throw new Error(`Set compaction.thinkingLevel to one of ${THINKING_LEVELS.join("|")} in your global settings.json`);
	}
	return value as ThinkingLevel;
}

export default function compactModelExtension(pi: ExtensionAPI): void {
	pi.on("session_before_compact", async (event, ctx) => {
		const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
		const { compaction: compactionSettings } = settings.getGlobalSettings() as CompactModelSettings;
		if (compactionSettings !== undefined && (typeof compactionSettings !== "object" || compactionSettings === null)) {
			ctx.ui.notify("Compaction failed: Set compaction to an object with model and thinkingLevel", "error");
			return { cancel: true };
		}
		const compactionModel = compactionSettings?.model;
		const compactionThinkingLevel = compactionSettings?.thinkingLevel;
		const additionalInstructions = collectCompactionInstructions();
		if (compactionModel === undefined && compactionThinkingLevel === undefined && !additionalInstructions) return;

		const configured = compactionModel !== undefined || compactionThinkingLevel !== undefined;
		try {
			let model = ctx.model;
			if (compactionModel !== undefined) {
				const { provider, id } = parseCompactionModel(compactionModel);
				model = ctx.modelRegistry.find(provider, id);
				if (!model) throw new Error(`Unknown compaction model ${compactionModel}`);
			}
			if (!model) return;
			const thinkingLevel = compactionThinkingLevel === undefined
				? pi.getThinkingLevel()
				: parseCompactionThinkingLevel(compactionThinkingLevel);
			ctx.ui.notify(
				`Compaction: ${model.provider}/${model.id} [${thinkingLevel}] (${event.reason})`,
				"info",
			);

			const instructions = [event.customInstructions, additionalInstructions].filter(Boolean).join("\n\n");
			// Pi carries file lists from its own summaries. Carry ours across repeated hook summaries.
			const previous = [...event.branchEntries].reverse().find(entry => entry.type === "compaction");
			const details = previous?.details as Partial<CompactionDetails> | undefined;
			const preparation = { ...event.preparation };
			if (previous?.fromHook && Array.isArray(details?.readFiles) && Array.isArray(details?.modifiedFiles)) {
				const { fileOps } = preparation;
				preparation.fileOps = { ...fileOps,
					read: new Set([...fileOps.read, ...details.readFiles]),
					edited: new Set([...fileOps.edited, ...details.modifiedFiles]),
				};
			}

			const compaction = await compact(
				preparation, model, undefined, undefined, instructions, event.signal, thinkingLevel,
				ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), undefined, settings.getRetrySettings(),
			);
			compaction.details = Object.assign({}, compaction.details, {
				compactionModel: `${model.provider}/${model.id}`,
				compactionThinkingLevel: thinkingLevel,
			});
			return { compaction };
		} catch (error) {
			if (!event.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Compaction failed: ${message}`, "error");
			}
			if (configured) return { cancel: true };
		}
	});
}
