import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
  collectOutcome,
  FILES,
  findLastIndex,
  isProcessAlive,
  readJson,
  removeFile,
  renderTranscript,
  requestMarker,
  THINKING_LEVELS,
  writeJsonAtomic,
  type AdvisorModel,
  type AdvisorRequest,
  type AdvisorResponse,
  type ReadyInfo,
  type ThinkingLevel,
} from "./bridge.ts";
import { closePane, openPane, resolveMuxHost, type MuxHost, type MuxPane } from "./mux.ts";

export const TOOL_NAME = "ask_advisor";
export const ADVISOR_TOOLS = ["read", "grep", "find", "ls"];
export const MAX_CALLS_PER_RUN = 5;
const STATUS_KEY = "advisor";
const READY_TIMEOUT_MS = 20_000;
const RESPONSE_TIMEOUT_MS = 10 * 60_000;
const POLL_MS = 250;
const FIRST_ROUND_CHARS = 12_000;
const LATER_ROUND_CHARS = 6_000;
const ENTRY_FILE = fileURLToPath(new URL("./index.ts", import.meta.url));
const ADVISOR_PROMPT = readFileSync(new URL("./advisor-prompt.md", import.meta.url), "utf8");

export type AdvisorMode = "off" | "once" | "on";
export type AdvisorConfig = { provider?: string; modelId?: string; thinking: ThinkingLevel; splitRatio: number };

const DEFAULT_CONFIG: AdvisorConfig = { thinking: "high", splitRatio: 0.4 };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function configPath(): string {
  return join(getAgentDir(), "advisor.json");
}

export function loadConfig(path = configPath()): AdvisorConfig {
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
  const config = { ...DEFAULT_CONFIG };
  if (typeof raw.provider === "string" && typeof raw.modelId === "string") {
    config.provider = raw.provider;
    config.modelId = raw.modelId;
  }
  if (THINKING_LEVELS.includes(raw.thinking as ThinkingLevel)) config.thinking = raw.thinking as ThinkingLevel;
  if (typeof raw.splitRatio === "number" && raw.splitRatio >= 0.2 && raw.splitRatio <= 0.8) {
    config.splitRatio = raw.splitRatio;
  }
  return config;
}

/** Persist only model, thinking, and split ratio. The mode always starts at off. */
export function saveConfig(config: AdvisorConfig, path = configPath()): void {
  const { provider, modelId, thinking, splitRatio } = config;
  mkdirSync(join(path, ".."), { recursive: true });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ provider, modelId, thinking, splitRatio }, null, 2)}\n`);
  renameSync(tmp, path);
}

type ModelLike = { provider: string; id: string; reasoning?: boolean; thinkingLevelMap?: Record<string, unknown> };

/** Same rule as pi-ai getSupportedThinkingLevels; kept local because the extension view does not export it. */
export function supportedThinkingLevels(model: ModelLike): ThinkingLevel[] {
  if (!model.reasoning) return ["off"];
  return THINKING_LEVELS.filter((level) => {
    const mapped = model.thinkingLevelMap?.[level];
    if (mapped === null) return false;
    return level === "xhigh" || level === "max" ? mapped !== undefined : true;
  });
}

export function clampThinking(model: ModelLike, level: ThinkingLevel): ThinkingLevel {
  const supported = supportedThinkingLevels(model);
  if (supported.includes(level)) return level;
  const index = THINKING_LEVELS.indexOf(level);
  return supported.find((candidate) => THINKING_LEVELS.indexOf(candidate) > index)
    ?? [...supported].reverse().find((candidate) => THINKING_LEVELS.indexOf(candidate) < index)
    ?? "off";
}

/** Quote one word for POSIX sh. */
export function shellQuote(word: string): string {
  return `'${word.replaceAll("'", "'\\''")}'`;
}

export function buildLaunchScript(options: {
  bridgeDir: string;
  cwd: string;
  model: AdvisorModel;
  promptFile: string;
}): string {
  const argv = [
    process.execPath, process.argv[1] ?? "pi",
    "--no-session", "--offline", "--name", "Advisor",
    "--provider", options.model.provider, "--model", options.model.modelId, "--thinking", options.model.thinking,
    "--tools", ADVISOR_TOOLS.join(","), "--exclude-tools", "mcp__*", "--no-mcp",
    "-ne", "-e", ENTRY_FILE, "--append-system-prompt", options.promptFile,
  ];
  return [
    "#!/bin/sh",
    `cd ${shellQuote(options.cwd)} || exit 1`,
    `export PI_ADVISOR_ROLE=advisor PI_ADVISOR_BRIDGE=${shellQuote(options.bridgeDir)}`,
    `exec ${argv.map(shellQuote).join(" ")}`,
    "",
  ].join("\n");
}

export default function advisorExtension(pi: ExtensionAPI): void {
  if (process.env.PI_ADVISOR_ROLE === "advisor") {
    registerAdvisorRole(pi, process.env.PI_ADVISOR_BRIDGE ?? "");
  } else {
    registerExecutorRole(pi);
  }
}

// ---------------------------------------------------------------- advisor pane

function registerAdvisorRole(pi: ExtensionAPI, bridgeDir: string): void {
  let ctxRef: ExtensionContext | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let pending: AdvisorRequest | undefined;
  let freshMarker: string | undefined;
  let startedAt = Date.now();
  let lastSeenId: string | undefined;

  const poll = async () => {
    const ctx = ctxRef;
    if (!ctx || !bridgeDir) return;
    let request: AdvisorRequest | undefined;
    try {
      request = readJson<AdvisorRequest>(bridgeDir, FILES.request);
    } catch {
      return; // Partially visible file; the next poll rereads it.
    }
    if (!request || request.id === lastSeenId) return;
    lastSeenId = request.id;
    pending = request;
    startedAt = Date.now();
    if (request.fresh) freshMarker = requestMarker(request.id);

    const model = ctx.modelRegistry.find(request.model.provider, request.model.modelId);
    if (model && (ctx.model?.provider !== model.provider || ctx.model?.id !== model.id)) {
      await pi.setModel(model);
    }
    if (pi.getThinkingLevel() !== request.model.thinking) pi.setThinkingLevel(request.model.thinking);

    writeJsonAtomic(bridgeDir, FILES.accepted, { id: request.id });
    ctx.ui.setStatus(STATUS_KEY, `Advisor · answering R${request.round}`);
    await pi.sendUserMessage(request.body, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
  };

  pi.on("session_start", (_event, ctx) => {
    ctxRef = ctx;
    // Defense in depth: the launch flags already restrict tools.
    pi.setActiveTools(pi.getActiveTools().filter((name) => ADVISOR_TOOLS.includes(name)));
    if (!bridgeDir) {
      ctx.ui.notify("Advisor role started without PI_ADVISOR_BRIDGE.", "error");
      return;
    }
    ctx.ui.setStatus(STATUS_KEY, "Advisor · read-only · waiting");
    writeJsonAtomic(bridgeDir, FILES.ready, { pid: process.pid, startedAt: Date.now() } satisfies ReadyInfo);
    timer ??= setInterval(() => void poll().catch(() => undefined), POLL_MS);
  });

  pi.on("tool_call", (event) => {
    const name = (event as { toolName?: string }).toolName ?? "";
    if (!ADVISOR_TOOLS.includes(name)) return { block: true, reason: "The advisor pane is read-only." };
    return undefined;
  });

  // A new topic hides earlier rounds from the model without losing the scrollback.
  pi.on("context", (event) => {
    if (!freshMarker) return undefined;
    const marker = freshMarker;
    const start = findLastIndex(event.messages, (message) => {
      const content = (message as { role?: string; content?: unknown }).content;
      const text = typeof content === "string" ? content
        : Array.isArray(content) ? content.map((part) => (part as { text?: string }).text ?? "").join("") : "";
      return (message as { role?: string }).role === "user" && text.startsWith(marker);
    });
    return start > 0 ? { messages: event.messages.slice(start) } : undefined;
  });

  pi.on("agent_settled", (_event, ctx) => {
    if (!pending || !bridgeDir) return;
    const outcome = collectOutcome(ctx.sessionManager.getBranch() as never, pending.id);
    if (!outcome) {
      ctx.ui.setStatus(STATUS_KEY, `Advisor · R${pending.round} paused · type to steer, the next answer is sent`);
      return;
    }
    const response: AdvisorResponse = {
      id: pending.id, ...outcome, durationMs: Date.now() - startedAt, completedAt: Date.now(),
    };
    writeJsonAtomic(bridgeDir, FILES.response, response);
    ctx.ui.setStatus(STATUS_KEY, `Advisor · read-only · sent R${pending.round}`);
    pending = undefined;
  });

  pi.on("session_shutdown", () => {
    if (timer) clearInterval(timer);
    timer = undefined;
    if (bridgeDir) removeFile(bridgeDir, FILES.ready);
  });
}

// ---------------------------------------------------------------- executor

type PaneState = { host: MuxHost; pane: MuxPane; pid: number; cwd: string };

function registerExecutorRole(pi: ExtensionAPI): void {
  let mode: AdvisorMode = "off";
  let config = loadConfig();
  let pane: PaneState | undefined;
  let bridgeDir: string | undefined;
  let round = 0;
  let callsThisRun = 0;
  let lastEntryId: string | undefined;
  let nextFresh = true;
  let requestSeq = 0;

  const modelLabel = () => (config.provider && config.modelId ? `${config.provider}/${config.modelId}` : "current model");

  const updateStatus = (ctx: ExtensionContext) => {
    if (mode === "off") {
      ctx.ui.setStatus(STATUS_KEY, pane ? "Advisor (standby)" : undefined);
      return;
    }
    const roundText = round > 0 ? ` · R${round}` : "";
    ctx.ui.setStatus(STATUS_KEY, `Advisor (${mode}): ${modelLabel()} [${config.thinking}]${roundText}`);
  };

  const syncTools = () => {
    const active = pi.getActiveTools();
    const has = active.includes(TOOL_NAME);
    if (mode !== "off" && !has) pi.setActiveTools([...active, TOOL_NAME]);
    if (mode === "off" && has) pi.setActiveTools(active.filter((name) => name !== TOOL_NAME));
  };

  const setMode = (next: AdvisorMode, ctx: ExtensionContext) => {
    mode = next;
    syncTools();
    updateStatus(ctx);
  };

  const resolveModel = (ctx: ExtensionContext): AdvisorModel | undefined => {
    const model = config.provider && config.modelId
      ? ctx.modelRegistry.find(config.provider, config.modelId)
      : ctx.model;
    if (!model) return undefined;
    return { provider: model.provider, modelId: model.id, thinking: clampThinking(model, config.thinking) };
  };

  const paneAlive = (): boolean => {
    if (!pane || !bridgeDir) return false;
    const ready = readJson<ReadyInfo>(bridgeDir, FILES.ready);
    return ready?.pid === pane.pid && isProcessAlive(pane.pid);
  };

  const ensureBridge = (): string => {
    if (!bridgeDir) {
      // Only [0-9a-z-] in the path: the Herdr launch command passes it through a shell.
      bridgeDir = join(tmpdir(), `pi-advisor-${process.pid}-${randomBytes(4).toString("hex")}`);
      mkdirSync(bridgeDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(bridgeDir, "advisor-prompt.md"), ADVISOR_PROMPT, { mode: 0o600 });
    }
    return bridgeDir;
  };

  const shutdownPane = async () => {
    const current = pane;
    pane = undefined;
    if (!current) return;
    try {
      process.kill(current.pid, "SIGTERM");
    } catch {
      // Already exited.
    }
    await closePane(pi, current.host, current.pane, current.cwd);
  };

  const startPane = async (ctx: ExtensionContext, model: AdvisorModel, signal?: AbortSignal): Promise<void> => {
    const host = resolveMuxHost(process.env);
    if ("error" in host) throw new Error(host.error);
    const dir = ensureBridge();
    for (const name of [FILES.ready, FILES.request, FILES.accepted, FILES.response]) removeFile(dir, name);
    const launch = join(dir, FILES.launch);
    writeFileSync(launch, buildLaunchScript({
      bridgeDir: dir, cwd: ctx.cwd, model, promptFile: join(dir, "advisor-prompt.md"),
    }), { mode: 0o700 });

    const opened = await openPane(pi, host, ctx.cwd, config.splitRatio, launch);
    const deadline = Date.now() + READY_TIMEOUT_MS;
    while (Date.now() < deadline) {
      if (signal?.aborted) break;
      const ready = readJson<ReadyInfo>(dir, FILES.ready);
      if (ready && isProcessAlive(ready.pid)) {
        pane = { host, pane: opened, pid: ready.pid, cwd: ctx.cwd };
        round = 0;
        nextFresh = true;
        return;
      }
      await delay(200);
    }
    await closePane(pi, host, opened, ctx.cwd);
    throw new Error(signal?.aborted ? "cancelled while the advisor pane started" : "the advisor pane did not become ready in 20s");
  };

  const buildRequest = (ctx: ExtensionContext, question: string, hintFiles: string[], fresh: boolean): string => {
    const branch = ctx.sessionManager.getBranch() as Array<{ type: string; id?: string }>;
    const sinceIndex = !fresh && lastEntryId ? branch.findIndex((entry) => entry.id === lastEntryId) + 1 : 0;
    const transcript = renderTranscript(branch.slice(sinceIndex) as never,
      fresh ? FIRST_ROUND_CHARS : LATER_ROUND_CHARS, TOOL_NAME);
    lastEntryId = branch.at(-1)?.id ?? lastEntryId;

    const id = `${process.pid}-${++requestSeq}`;
    const sections = [
      `${requestMarker(id)} · R${round}${fresh ? " · new topic" : ""}]`,
      transcript ? `## ${fresh ? "Executor session so far" : "Executor progress since your last answer"}\n\n${transcript}` : "",
      hintFiles.length ? `## Files the executor suggests reading\n\n${hintFiles.map((file) => `- ${file}`).join("\n")}` : "",
      `## Question\n\n${question}`,
    ];
    return JSON.stringify({ id, body: sections.filter(Boolean).join("\n\n") });
  };

  pi.registerTool({
    name: TOOL_NAME,
    label: "Ask Advisor",
    description:
      "Ask a read-only advisor running a stronger model in a side pane. The advisor sees your recent session and can read files. Use it for plan review, hard debugging, or design decisions before costly or risky work.",
    promptSnippet: "Consult the read-only advisor pane for plan review, debugging, or design decisions.",
    promptGuidelines: [
      "Use ask_advisor before risky or hard-to-reverse changes, when stuck after two failed attempts, or when the user asked to consult the advisor.",
      "Ask one specific question per call; state what you tried and what you need decided. The advisor already sees your session.",
      `ask_advisor allows at most ${MAX_CALLS_PER_RUN} calls per run. Treat its answer as advice: verify it against the code.`,
    ],
    parameters: Type.Object({
      question: Type.String({ description: "The specific question or decision for the advisor." }),
      hint_files: Type.Optional(Type.Array(Type.String(), { description: "Paths the advisor should read first." })),
      new_topic: Type.Optional(Type.Boolean({ description: "Drop earlier advisor rounds and start a new topic." })),
    }),
    async execute(_toolCallId, params, signal, onUpdate, ctx) {
      const fail = (text: string) => ({ content: [{ type: "text" as const, text }], details: {}, isError: true });
      if (mode === "off") return fail("The advisor is off. The user can enable it with /advisor.");
      if (callsThisRun >= MAX_CALLS_PER_RUN) {
        return fail(`Advisor limit reached: ${MAX_CALLS_PER_RUN} calls in this run. Continue without the advisor.`);
      }
      const question = params.question.trim();
      if (!question) return fail("question is required.");
      const model = resolveModel(ctx);
      if (!model) return fail(`Advisor model ${modelLabel()} is not available. Choose another with /advisor.`);
      callsThisRun += 1;

      try {
        if (!paneAlive()) {
          await shutdownPane();
          onUpdate?.({ content: [{ type: "text", text: "Starting the advisor pane…" }], details: {} });
          await startPane(ctx, model, signal);
        }
      } catch (error) {
        updateStatus(ctx);
        return fail(`Cannot start the advisor pane: ${errorMessage(error)}`);
      }

      const dir = ensureBridge();
      const fresh = nextFresh || params.new_topic === true;
      round = fresh ? 1 : round + 1;
      nextFresh = false;
      updateStatus(ctx);
      const { id, body } = JSON.parse(buildRequest(ctx, question, params.hint_files ?? [], fresh)) as { id: string; body: string };
      removeFile(dir, FILES.response);
      writeJsonAtomic(dir, FILES.request, {
        id, round, fresh, model, body, createdAt: Date.now(),
      } satisfies AdvisorRequest);

      const started = Date.now();
      let lastBeat = 0;
      while (Date.now() - started < RESPONSE_TIMEOUT_MS) {
        if (signal?.aborted) return fail("Cancelled while waiting for the advisor. Its answer stays in the side pane.");
        let response: AdvisorResponse | undefined;
        try {
          response = readJson<AdvisorResponse>(dir, FILES.response);
        } catch {
          response = undefined;
        }
        if (response?.id === id) {
          if (response.error) return fail(`Advisor error (${response.model}): ${response.error}`);
          const seconds = Math.round(response.durationMs / 1000);
          const tokens = response.usage.input + response.usage.output + response.usage.cacheRead;
          const header = `[Advisor R${round} · ${response.model} · ${seconds}s · ${tokens} tokens]`;
          const steering = response.steering.length
            ? `\n\nThe user steered the advisor in its pane:\n${response.steering.map((text) => `- ${text}`).join("\n")}`
            : "";
          return {
            content: [{ type: "text", text: `${header}\n\n${response.reply ?? ""}${steering}` }],
            details: { round, model: response.model, usage: response.usage, durationMs: response.durationMs },
          };
        }
        const elapsed = Date.now() - started;
        if (elapsed - lastBeat >= 2_000) {
          lastBeat = elapsed;
          if (!paneAlive()) {
            pane = undefined;
            updateStatus(ctx);
            return fail("The advisor pane closed before it answered.");
          }
          const accepted = readJson<{ id: string }>(dir, FILES.accepted)?.id === id;
          onUpdate?.({
            content: [{ type: "text", text: `Advisor R${round} ${accepted ? "thinking" : "queued"} · ${Math.round(elapsed / 1000)}s` }],
            details: {},
          });
        }
        await delay(POLL_MS);
      }
      return fail("The advisor did not answer within 10 minutes. Its pane stays open.");
    },
  });

  const configure = async (ctx: ExtensionContext) => {
    const models = ctx.modelRegistry.getAvailable();
    if (models.length === 0) {
      ctx.ui.notify("No models with credentials are available.", "error");
      return;
    }
    const labels = models.map((model) => `${model.provider}/${model.id}`);
    const picked = await ctx.ui.select(`Advisor model (now ${modelLabel()})`, labels);
    const model = picked ? models[labels.indexOf(picked)] : undefined;
    if (!model) return;
    const levels = supportedThinkingLevels(model);
    const thinking = levels.length === 1
      ? levels[0]!
      : (await ctx.ui.select(`Thinking for ${picked} (now ${config.thinking})`, levels)) as ThinkingLevel | undefined;
    if (!thinking) return;
    config = { ...config, provider: model.provider, modelId: model.id, thinking };
    saveConfig(config);
    updateStatus(ctx);
    ctx.ui.notify(`Advisor model: ${picked} [${thinking}]. It applies to the next question.`, "info");
  };

  const pickRatio = async (ctx: ExtensionContext) => {
    const options = ["30%", "40%", "50%", "60%"];
    const picked = await ctx.ui.select(`Advisor pane width (now ${Math.round(config.splitRatio * 100)}%)`, options);
    if (!picked) return;
    config = { ...config, splitRatio: Number.parseInt(picked, 10) / 100 };
    saveConfig(config);
    ctx.ui.notify(`Advisor pane width: ${picked}. It applies when the pane opens next.`, "info");
  };

  pi.registerCommand("advisor", {
    description: "Turn the advisor on or off, choose its model, or close its pane",
    handler: async (args, ctx) => {
      const direct = args.trim().toLowerCase();
      if (direct === "on" || direct === "off" || direct === "once") {
        setMode(direct, ctx);
        ctx.ui.notify(`Advisor: ${direct}.`, "info");
        return;
      }
      const items = {
        on: "On — the agent may consult the advisor",
        once: "Once — allow consultation for the next run",
        off: "Off — remove the ask_advisor tool",
        model: "Configure Model & Thinking",
        ratio: "Pane width",
        close: "Close advisor pane",
      };
      const choices = Object.values(items).filter((label) => label !== items.close || pane);
      const choice = await ctx.ui.select(`Advisor is ${mode} · ${modelLabel()} [${config.thinking}]`, choices);
      if (choice === items.on || choice === items.once || choice === items.off) {
        const next = choice === items.on ? "on" : choice === items.once ? "once" : "off";
        setMode(next, ctx);
      } else if (choice === items.model) {
        await configure(ctx);
      } else if (choice === items.ratio) {
        await pickRatio(ctx);
      } else if (choice === items.close) {
        await shutdownPane();
        updateStatus(ctx);
      }
    },
  });

  pi.registerCommand("ask", {
    description: "Ask the agent to consult the advisor: /ask <question>",
    handler: async (args, ctx) => {
      if (mode === "off") setMode("once", ctx);
      const question = args.trim();
      if (!question) {
        ctx.ui.notify("Advisor armed for the next run.", "info");
        return;
      }
      const prompt = `${question}\n\nConsult the advisor with ${TOOL_NAME} about this before you act.`;
      await pi.sendUserMessage(prompt, ctx.isIdle() ? undefined : { deliverAs: "followUp" });
    },
  });

  pi.registerShortcut("alt+a", {
    description: "Toggle the advisor on or off",
    handler: (ctx) => {
      setMode(mode === "off" ? "on" : "off", ctx);
      ctx.ui.notify(`Advisor: ${mode}.`, "info");
    },
  });

  pi.on("session_start", (_event, ctx) => {
    config = loadConfig();
    syncTools();
    updateStatus(ctx);
  });

  // /reload and other tool resets must not expose the tool while off.
  pi.on("before_agent_start", () => {
    syncTools();
  });

  pi.on("agent_start", () => {
    callsThisRun = 0;
  });

  pi.on("agent_settled", (event, ctx) => {
    // "Once" lasts for one completed run; an aborted run keeps it armed.
    if (mode === "once" && !(event as { aborted?: boolean }).aborted) setMode("off", ctx);
  });

  // Pi rebuilds extensions on /new, resume, fork, and reload, so the pane cannot
  // outlive this instance: close it on every shutdown to avoid orphans.
  pi.on("session_shutdown", async () => {
    await shutdownPane();
    if (bridgeDir) rmSync(bridgeDir, { recursive: true, force: true });
    bridgeDir = undefined;
  });
}
