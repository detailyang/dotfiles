import type {
  ExtensionAPI,
  ExtensionCommandContext,
} from "@earendil-works/pi-coding-agent";

import { openHerdrBtw } from "./herdr.ts";
import { openRexBtw } from "./rex.ts";
import {
  report,
  resolveBtwHost,
  type BtwDirection,
  type BtwLocation,
  type HerdrDirection,
  type RexLocation,
} from "./shared.ts";

type Choice<V extends string> = { label: string; value: V };

const LOCATION_TITLE = "Open BTW in:";
const DIRECTION_TITLE = "BTW pane direction:";

const HERDR_LOCATIONS: ReadonlyArray<Choice<BtwLocation>> = [
  { label: "New pane in current tab", value: "pane" },
  { label: "New pane in new tab", value: "tab" },
];

const REX_LOCATIONS: ReadonlyArray<Choice<RexLocation>> = [
  { label: "New pane in floating window", value: "float" },
  ...HERDR_LOCATIONS,
];

// The first entry is the default. Herdr splits panes only to the right or down.
const HERDR_DIRECTIONS: ReadonlyArray<Choice<HerdrDirection>> = [
  { label: "Right", value: "right" },
  { label: "Down", value: "down" },
];

const REX_DIRECTIONS: ReadonlyArray<Choice<BtwDirection>> = [
  ...HERDR_DIRECTIONS,
  { label: "Left", value: "left" },
  { label: "Up", value: "up" },
];

async function choose<V extends string>(
  ctx: ExtensionCommandContext,
  title: string,
  choices: ReadonlyArray<Choice<V>>,
): Promise<V | undefined> {
  const choice = await ctx.ui.select(
    title,
    choices.map(({ label }) => label),
  );
  if (choice === undefined) {
    report(ctx, "BTW cancelled.", "info");
    return undefined;
  }

  const value = choices.find(({ label }) => label === choice)?.value;
  if (!value) {
    report(ctx, `Cannot open BTW: unknown choice ${choice}.`, "error");
    return undefined;
  }

  return value;
}

async function choosePlacement<D extends BtwDirection>(
  ctx: ExtensionCommandContext,
  location: BtwLocation,
  directions: ReadonlyArray<Choice<D>>,
): Promise<{ kind: "pane"; direction: D } | { kind: "tab" } | undefined> {
  if (location === "tab") return { kind: "tab" };

  const direction = await choose(ctx, DIRECTION_TITLE, directions);
  return direction === undefined ? undefined : { kind: "pane", direction };
}

export function registerBtwExtension(
  pi: ExtensionAPI,
  env: NodeJS.ProcessEnv,
): void {
  const handler = async (args: string, ctx: ExtensionCommandContext): Promise<void> => {
    if (!ctx.hasUI) return;

    const host = resolveBtwHost(env);
    if ("error" in host) {
      report(ctx, `Cannot open BTW: ${host.error}`, "error");
      return;
    }

    const parentSessionFile = ctx.sessionManager.getSessionFile();
    if (!parentSessionFile) {
      report(ctx, "Cannot fork BTW: the current Pi session is not persisted.", "error");
      return;
    }

    const question = args.trim();
    if (host.provider === "herdr") {
      const location = await choose(ctx, LOCATION_TITLE, HERDR_LOCATIONS);
      if (!location) return;

      const placement = await choosePlacement(ctx, location, HERDR_DIRECTIONS);
      if (!placement) return;

      await openHerdrBtw(pi, ctx, host, placement, parentSessionFile, question);
      return;
    }

    const location = await choose(ctx, LOCATION_TITLE, REX_LOCATIONS);
    if (!location) return;

    if (location === "float") {
      await openRexBtw(pi, ctx, host, { kind: "float" }, parentSessionFile, question);
      return;
    }

    const placement = await choosePlacement(ctx, location, REX_DIRECTIONS);
    if (!placement) return;

    await openRexBtw(pi, ctx, host, placement, parentSessionFile, question);
  };

  pi.registerCommand("btw", {
    description: "Fork the current Pi conversation into a new pane, tab, or Rex floating window.",
    handler,
  });
}

export default function btwExtension(pi: ExtensionAPI): void {
  registerBtwExtension(pi, process.env);
}
