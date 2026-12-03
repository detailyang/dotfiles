import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import compactModel from "../extensions/compact-model/index.ts";
import {
	clearCompactionInstructionsSupplier,
	resetCompactionInstructionsSuppliers,
	setCompactionInstructionsSupplier,
} from "../extensions/shared/compaction.ts";
import { createExtensionHarness } from "./helpers/extension.ts";

const preparation = () => ({
	firstKeptEntryId: "keep", tokensBefore: 1234, messagesToSummarize: [],
	turnPrefixMessages: [], isSplitTurn: false, fileOps: { read: new Set<string>(), edited: new Set<string>(), written: new Set<string>() },
});

const previousSummary = () => ({
	signal: new AbortController().signal,
	reason: "manual",
	branchEntries: [{ type: "compaction", fromHook: true, details: {
		compactionModel: "offline/group/previous", readFiles: ["previous.md"], modifiedFiles: ["previous.ts"],
	} }],
	preparation: preparation(),
});

function harness(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "pi-compact-model-"));
	const previousDir = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previousDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousDir;
		resetCompactionInstructionsSuppliers();
		rmSync(dir, { recursive: true, force: true });
	});
	const settings = join(dir, "settings.json");
	writeFileSync(settings, "{}");
	const h = createExtensionHarness(compactModel);
	h.ctx.model = { provider: "offline", id: "chat" };
	const model = { provider: "offline", id: "group/summary", contextWindow: 100_000, maxTokens: 1000 };
	h.ctx.modelRegistry.find = (provider: string, id: string) =>
		provider === model.provider && id === model.id ? model : undefined;
	const prompts: string[] = [];
	const models: unknown[] = [];
	h.ctx.modelRegistry.streamSimple = (selected: unknown, context: unknown) => {
		models.push(selected);
		prompts.push(JSON.stringify(context));
		return { result: async () => ({ stopReason: "stop", content: [{ type: "text", text: "Offline summary" }] }) };
	};
	return { h, settings, model, prompts, models };
}

test("compaction uses the configured model and thinking level for every reason", async (t) => {
	const { h, settings, prompts, model, models } = harness(t);
	writeFileSync(settings, JSON.stringify({
		compaction: { model: "offline/group/summary", thinkingLevel: "high" },
	}));
	for (const reason of ["manual", "threshold", "overflow"]) {
		const [result] = await h.emit("session_before_compact", { ...previousSummary(), reason,
			customInstructions: reason === "manual" ? "Keep decisions" : undefined });
		assert.match(result?.compaction?.summary ?? "", /^Offline summary/);
		assert.deepEqual(result.compaction.details, {
			compactionModel: "offline/group/summary", compactionThinkingLevel: "high",
			readFiles: ["previous.md"], modifiedFiles: ["previous.ts"],
		});
		assert.equal(result.compaction.firstKeptEntryId, "keep");
		assert.match(prompts.at(-1)!, reason === "manual" ? /Keep decisions/ : /summary/i);
		assert.equal(h.notices.at(-1), `Compaction: offline/group/summary [high] (${reason})`);
		assert.equal(h.ctx.model.id, "chat");
	}
	assert.equal(prompts.length, 3);
	assert.equal(models.at(-1), model);
});

test("an unusable compaction model stops compaction and says which one", async (t) => {
	const { h, settings } = harness(t);
	writeFileSync(settings, JSON.stringify({ compaction: { model: "offline/missing", thinkingLevel: "low" } }));
	assert.deepEqual(await h.emit("session_before_compact", previousSummary()), [{ cancel: true }]);
	assert.match(h.notices.at(-1)!, /offline\/missing/);

	writeFileSync(settings, JSON.stringify({ compaction: { model: "not-a-model" } }));
	assert.deepEqual(await h.emit("session_before_compact", previousSummary()), [{ cancel: true }]);
	assert.match(h.notices.at(-1)!, /provider\/modelId/);
});

test("an invalid thinking level stops compaction instead of falling back", async (t) => {
	const { h, settings } = harness(t);
	writeFileSync(settings, JSON.stringify({ compaction: { thinkingLevel: "turbo" } }));
	assert.deepEqual(await h.emit("session_before_compact", previousSummary()), [{ cancel: true }]);
	assert.match(h.notices.at(-1)!, /compaction\.thinkingLevel/);
});

test("the session thinking level applies when no level is configured", async (t) => {
	const { h, settings } = harness(t);
	writeFileSync(settings, JSON.stringify({ compaction: { model: "offline/group/summary" } }));
	const [result] = await h.emit("session_before_compact", previousSummary());
	assert.equal(result.compaction.details.compactionThinkingLevel, "off");
	assert.equal(h.notices.at(-1), "Compaction: offline/group/summary [off] (manual)");
});

test("without settings or instruction suppliers the hook stays out of the way", async (t) => {
	const { h } = harness(t);
	assert.deepEqual(await h.emit("session_before_compact", previousSummary()), [undefined]);
	setCompactionInstructionsSupplier("probe", () => undefined);
	assert.deepEqual(await h.emit("session_before_compact", previousSummary()), [undefined]);
	clearCompactionInstructionsSupplier("probe");
});

test("registered instruction suppliers join the compaction instructions", async (t) => {
	const { h, prompts } = harness(t);
	setCompactionInstructionsSupplier("probe", () => "Probe summary instructions");
	setCompactionInstructionsSupplier("other", () => undefined);
	const [result] = await h.emit("session_before_compact", { ...previousSummary(), customInstructions: "Keep decisions" });
	assert.match(result.compaction.summary, /^Offline summary/);
	assert.match(prompts.at(-1)!, /Keep decisions/);
	assert.match(prompts.at(-1)!, /Probe summary instructions/);
	assert.equal(result.compaction.details.compactionModel, "offline/chat");
});
