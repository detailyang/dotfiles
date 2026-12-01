/**
 * Loop Extension
 *
 * Provides a /loop command that starts a follow-up loop with a breakout condition.
 * The loop keeps sending a prompt after successful runs until the agent signals
 * verified success or a blocker requiring user input, or the user stops it.
 */

import { Type } from "typebox";
import { type Api, type Model, type ProviderHeaders, type UserMessage } from "@earendil-works/pi-ai";
import { complete } from "@earendil-works/pi-ai/compat";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { compact, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Container, type SelectItem, SelectList, Text } from "@earendil-works/pi-tui";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import {
	buildLoopCompactionInstructions,
	buildLoopPrompt,
	getLoopConditionText,
	parseLoopArgs,
	parseStoredLoopState,
	summarizeLoopCondition,
	type LoopMode,
	type LoopStateData,
} from "./state.ts";

const LOOP_PRESETS = [
	{ value: "tests", label: "Until tests pass", description: "" },
	{ value: "custom", label: "Until custom condition", description: "" },
	{ value: "self", label: "Self driven (agent decides)", description: "" },
] as const;

const LOOP_STATE_ENTRY = "loop-state";
const MAX_STATUS_LENGTH = 64;

const HAIKU_MODEL_ID = "claude-haiku-4-5";

const SUMMARY_SYSTEM_PROMPT = `You summarize loop breakout conditions for a status widget.
Return a concise phrase (max 6 words) that says when the loop should stop.
Use plain text only, no quotes, no punctuation, no prefix.

Form should be "breaks when ...", "loops until ...", "stops on ...", "runs until ...", or similar.
Use the best form that makes sense for the loop condition.
`;

async function selectSummaryModel(
	ctx: ExtensionContext,
): Promise<{ model: Model<Api>; apiKey?: string; headers?: ProviderHeaders } | null> {
	if (!ctx.model) return null;

	if (ctx.model.provider === "anthropic") {
		const haikuModel = ctx.modelRegistry.find("anthropic", HAIKU_MODEL_ID);
		if (haikuModel) {
			const auth = await ctx.modelRegistry.getApiKeyAndHeaders(haikuModel);
			if (auth.ok) {
				return { model: haikuModel, apiKey: auth.apiKey, headers: auth.headers };
			}
		}
	}

	const auth = await ctx.modelRegistry.getApiKeyAndHeaders(ctx.model);
	if (!auth.ok) return null;
	return { model: ctx.model, apiKey: auth.apiKey, headers: auth.headers };
}

async function summarizeBreakoutCondition(
	ctx: ExtensionContext,
	mode: LoopMode,
	condition: string | undefined,
	signal: AbortSignal,
): Promise<string> {
	const fallback = summarizeLoopCondition(mode, condition);
	const selection = await selectSummaryModel(ctx);
	if (!selection || signal.aborted) return fallback;

	const conditionText = getLoopConditionText(mode, condition);
	const userMessage: UserMessage = {
		role: "user",
		content: [{ type: "text", text: conditionText }],
		timestamp: Date.now(),
	};

	const response = await complete(
		selection.model,
		{ systemPrompt: SUMMARY_SYSTEM_PROMPT, messages: [userMessage] },
		{ apiKey: selection.apiKey, headers: selection.headers, signal },
	);

	if (response.stopReason === "aborted" || response.stopReason === "error") {
		return fallback;
	}

	const summary = response.content
		.filter((c): c is { type: "text"; text: string } => c.type === "text")
		.map((c) => c.text)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim();

	if (!summary) return fallback;
	return summary.length > 60 ? `${summary.slice(0, 57)}...` : summary;
}

function updateStatus(ctx: ExtensionContext, state: LoopStateData): void {
	if (!ctx.hasUI) return;
	if (!state.active && state.blockedReason) {
		const text = `Loop blocked: ${state.blockedReason}`;
		const limitedText = text.length > MAX_STATUS_LENGTH ? `${text.slice(0, MAX_STATUS_LENGTH - 3)}...` : text;
		ctx.ui.setWidget("loop", [ctx.ui.theme.fg("warning", limitedText)]);
		return;
	}
	if (!state.active || !state.mode) {
		ctx.ui.setWidget("loop", undefined);
		return;
	}
	const loopCount = state.loopCount ?? 0;
	const turnText = `(turn ${loopCount})`;
	const summary = state.summary?.trim();
	const text = summary
		? `Loop active: ${summary} ${turnText}`
		: `Loop active ${turnText}`;
	ctx.ui.setWidget("loop", [ctx.ui.theme.fg("accent", text)]);
}

function loadState(ctx: ExtensionContext): LoopStateData {
	const entries = ctx.sessionManager.getBranch();
	for (let i = entries.length - 1; i >= 0; i--) {
		const entry = entries[i] as { type: string; customType?: string; data?: LoopStateData };
		if (entry.type === "custom" && entry.customType === LOOP_STATE_ENTRY && entry.data) {
			return parseStoredLoopState(entry.data);
		}
	}
	return { active: false };
}

export default function loopExtension(pi: ExtensionAPI): void {
	let loopState: LoopStateData = { active: false };
	let generation = 0;
	let continuationQueued = false;
	let lastFailure: string | undefined;
	let summaryAbort: AbortController | undefined;

	function invalidateRun(): void {
		generation++;
		continuationQueued = false;
		lastFailure = undefined;
		summaryAbort?.abort();
	}

	async function updateSummary(ctx: ExtensionContext): Promise<void> {
		if (!loopState.active || !loopState.mode) return;
		const expected = generation;
		const snapshot = loopState;
		summaryAbort?.abort();
		const controller = new AbortController();
		summaryAbort = controller;
		try {
			const summary = await summarizeBreakoutCondition(ctx, snapshot.mode!, snapshot.condition, controller.signal);
			if (generation !== expected || controller.signal.aborted) return;
			loopState = { ...loopState, summary };
			persistState(loopState);
			updateStatus(ctx, loopState);
		} catch {
			// The local condition summary remains usable if the optional model call fails.
		}
	}

	function persistState(state: LoopStateData): void {
		pi.appendEntry(LOOP_STATE_ENTRY, state);
	}

	function setLoopState(state: LoopStateData, ctx: ExtensionContext): void {
		invalidateRun();
		loopState = state;
		persistState(state);
		updateStatus(ctx, state);
	}

	function clearLoopState(ctx: ExtensionContext): void {
		setLoopState({ active: false }, ctx);
	}

	function queueContinuation(ctx: ExtensionContext): void {
		if (continuationQueued || !loopState.active) return;
		continuationQueued = true;
		const expected = generation;
		queueMicrotask(() => {
			if (generation !== expected) return;
			continuationQueued = false;
			if (!ctx.signal?.aborted) triggerLoopPrompt(ctx);
		});
	}

	function triggerLoopPrompt(ctx: ExtensionContext): void {
		const prompt = loopState.prompt;
		if (!loopState.active || !loopState.mode || !prompt) return;
		if (ctx.hasPendingMessages()) return;

		const loopCount = (loopState.loopCount ?? 0) + 1;
		loopState = { ...loopState, loopCount };
		persistState(loopState);
		updateStatus(ctx, loopState);

		pi.sendMessage({
			customType: "loop",
			content: prompt,
			display: true
		}, {
			deliverAs: "followUp",
			triggerTurn: true
		});
	}

	async function showLoopSelector(ctx: ExtensionContext): Promise<LoopStateData | null> {
		const items: SelectItem[] = LOOP_PRESETS.map((preset) => ({
			value: preset.value,
			label: preset.label,
			description: preset.description,
		}));

		const selection = await ctx.ui.custom<string | null>((tui, theme, _kb, done) => {
			const container = new Container();
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));
			container.addChild(new Text(theme.fg("accent", theme.bold("Select a loop preset"))));

			const selectList = new SelectList(items, Math.min(items.length, 10), {
				selectedPrefix: (text) => theme.fg("accent", text),
				selectedText: (text) => theme.fg("accent", text),
				description: (text) => theme.fg("muted", text),
				scrollInfo: (text) => theme.fg("dim", text),
				noMatch: (text) => theme.fg("warning", text),
			});

			selectList.onSelect = (item) => done(item.value);
			selectList.onCancel = () => done(null);

			container.addChild(selectList);
			container.addChild(new Text(theme.fg("dim", "Press enter to confirm or esc to cancel")));
			container.addChild(new DynamicBorder((str) => theme.fg("accent", str)));

			return {
				render(width: number) {
					return container.render(width);
				},
				invalidate() {
					container.invalidate();
				},
				handleInput(data: string) {
					selectList.handleInput(data);
					tui.requestRender();
				},
			};
		});

		if (!selection) return null;

		switch (selection) {
			case "tests":
				return { active: true, mode: "tests", prompt: buildLoopPrompt("tests") };
			case "self":
				return { active: true, mode: "self", prompt: buildLoopPrompt("self") };
			case "custom": {
				const condition = await ctx.ui.editor("Enter loop breakout condition:", "");
				if (!condition?.trim()) return null;
				return {
					active: true,
					mode: "custom",
					condition: condition.trim(),
					prompt: buildLoopPrompt("custom", condition.trim()),
				};
			}
			default:
				return null;
		}
	}

	pi.registerTool({
		name: "signal_loop_success",
		label: "Signal Loop Success",
		description: "Stop the active loop when the breakout condition is satisfied. Only call this tool when explicitly instructed to do so by the user, tool or system prompt.",
		parameters: Type.Object({}),
		executionMode: "sequential",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			if (!loopState.active) {
				return {
					content: [{ type: "text", text: "No active loop is running." }],
					details: { active: false },
				};
			}

			clearLoopState(ctx);

			return {
				content: [{ type: "text", text: "Loop ended." }],
				details: { active: false },
			};
		},
	});

	pi.registerTool({
		name: "signal_loop_blocked",
		label: "Signal Loop Blocked",
		description: "Stop an active loop without claiming success when progress requires user input, permissions, manual action, or no defensible autonomous path remains. Use when the loop instructions request a blocked handoff; do not weaken its completion condition.",
		parameters: Type.Object({
			reason: Type.String({ minLength: 1, description: "Evidence gathered, attempted paths, the remaining blocker, and the next input or action needed." }),
		}, { additionalProperties: false }),
		executionMode: "sequential",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			if (!loopState.active) {
				return { content: [{ type: "text", text: "No active loop is running." }], details: loopState };
			}
			const reason = typeof params.reason === "string" ? params.reason.trim() : "";
			if (!reason) {
				return {
					content: [{ type: "text", text: "A blocked loop requires a reason with evidence, attempted paths, the blocker, and the next input or action needed." }],
					details: loopState,
					isError: true,
				};
			}
			setLoopState({ ...loopState, active: false, blockedReason: reason }, ctx);
			ctx.ui.notify(`Loop blocked: ${reason}`, "warning");
			return {
				content: [{ type: "text", text: `Loop stopped without success. The original completion condition remains unmet. Provide a final handoff and wait for explicit user instructions before restarting.\n\nReason: ${reason}` }],
				details: loopState,
			};
		},
	});

	pi.registerCommand("loop", {
		description: "Start a follow-up loop until its condition is met, it is blocked, or /loop stop is used",
		handler: async (args, ctx) => {
			const expected = generation;
			if (args.trim() === "stop") {
				const wasActive = loopState.active;
				clearLoopState(ctx);
				if (wasActive && !ctx.isIdle()) ctx.abort();
				ctx.ui.notify("Loop ended", "info");
				return;
			}
			let nextState = parseLoopArgs(args);
			if (!nextState) {
				if (ctx.mode !== "tui") {
					ctx.ui.notify("Usage: /loop tests | /loop custom <condition> | /loop self", "warning");
					return;
				}
				nextState = await showLoopSelector(ctx);
			}

			if (expected !== generation) return;
			if (!nextState) {
				ctx.ui.notify("Loop cancelled", "info");
				return;
			}

			if (loopState.active) {
				const confirm = ctx.hasUI
					? await ctx.ui.confirm("Replace active loop?", "A loop is already active. Replace it?")
					: true;
				if (expected !== generation) return;
				if (!confirm) {
					ctx.ui.notify("Loop unchanged", "info");
					return;
				}
			}

			const summarizedState: LoopStateData = { ...nextState, summary: summarizeLoopCondition(nextState.mode!, nextState.condition), loopCount: 0 };
			setLoopState(summarizedState, ctx);
			ctx.ui.notify("Loop active", "info");
			triggerLoopPrompt(ctx);

			void updateSummary(ctx);
		},
	});

	pi.on("agent_end", (event, ctx) => {
		if (!loopState.active) return;
		const assistant = [...event.messages].reverse().find((message) => message.role === "assistant");
		if (ctx.signal?.aborted || assistant?.stopReason === "aborted") {
			clearLoopState(ctx);
			ctx.ui.notify("Loop ended: operation cancelled.", "info");
			return;
		}
		if (assistant?.stopReason !== "stop") {
			lastFailure = assistant?.errorMessage || `No successful final response (${assistant?.stopReason ?? "missing"})`;
			return;
		}
		lastFailure = undefined;
		queueContinuation(ctx);
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!loopState.active || !lastFailure) return;
		const reason = lastFailure;
		clearLoopState(ctx);
		ctx.ui.notify(`Loop ended: ${reason}`, "warning");
	});

	pi.on("session_before_compact", async (event, ctx) => {
		const settings = SettingsManager.create(ctx.cwd, undefined, { projectTrusted: ctx.isProjectTrusted() });
		const { compactionModel } = settings.getGlobalSettings() as { compactionModel?: unknown };
		const loopInstructions = loopState.active && loopState.mode
			? buildLoopCompactionInstructions(loopState.mode, loopState.condition)
			: undefined;
		if (compactionModel === undefined && !loopInstructions) return;

		try {
			let model = ctx.model;
			if (compactionModel !== undefined) {
				const slash = typeof compactionModel === "string" ? compactionModel.indexOf("/") : -1;
				if (typeof compactionModel !== "string" || slash < 1 || slash === compactionModel.length - 1) {
					throw new Error("Set compactionModel to provider/modelId in your global settings.json");
				}
				model = ctx.modelRegistry.find(compactionModel.slice(0, slash), compactionModel.slice(slash + 1));
				if (!model) throw new Error(`Unknown compaction model ${compactionModel}`);
			}
			if (!model) return;
			const instructions = [event.customInstructions, loopInstructions].filter(Boolean).join("\n\n");
			// Pi carries file lists from its own summaries. Carry ours across repeated hook summaries.
			const previous = [...event.branchEntries].reverse().find(entry => entry.type === "compaction");
			const details = previous?.details as { compactionModel?: string; readFiles: string[]; modifiedFiles: string[] } | undefined;
			const preparation = { ...event.preparation };
			if (previous?.fromHook && details?.compactionModel) {
				const { fileOps } = preparation;
				preparation.fileOps = { ...fileOps,
					read: new Set([...fileOps.read, ...details.readFiles]),
					edited: new Set([...fileOps.edited, ...details.modifiedFiles]),
				};
			}
			const compaction = await compact(
				preparation, model, undefined, undefined, instructions, event.signal, pi.getThinkingLevel(),
				ctx.modelRegistry.streamSimple.bind(ctx.modelRegistry), undefined, settings.getRetrySettings(),
			);
			compaction.details = Object.assign({}, compaction.details, { compactionModel: `${model.provider}/${model.id}` });
			return { compaction };
		} catch (error) {
			if (!event.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Compaction failed: ${message}`, "error");
			}
			if (compactionModel !== undefined) return { cancel: true };
		}
	});

	function restoreLoopState(ctx: ExtensionContext): void {
		invalidateRun();
		loopState = loadState(ctx);
		updateStatus(ctx, loopState);
	}

	pi.on("session_start", (event, ctx) => {
		restoreLoopState(ctx);
		if (event.reason === "reload" && loopState.active) clearLoopState(ctx);
	});
	pi.on("session_tree", (_event, ctx) => restoreLoopState(ctx));
	pi.on("session_shutdown", () => {
		invalidateRun();
		loopState = { active: false };
	});

}
