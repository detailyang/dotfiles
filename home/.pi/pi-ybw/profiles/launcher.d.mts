export const PROFILES: Record<"advisor" | "orchestrator", { entry: string; sessions: string }>;
export function agentDir(env?: NodeJS.ProcessEnv): string;
export function scanArgs(args: readonly string[]): Set<string>;
export function readCoordinator(dir: string): { model?: string; thinking?: string };
export function buildArgs(
  profile: "advisor" | "orchestrator",
  args: readonly string[],
  options?: { dir?: string; coordinator?: { model?: string; thinking?: string } },
): string[];
export function launch(profile: "advisor" | "orchestrator", args?: readonly string[]): void;
