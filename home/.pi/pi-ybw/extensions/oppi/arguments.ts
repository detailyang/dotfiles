/**
 * What models from other harnesses send: argument aliases, and a missing-argument error that
 * names every parameter the tool takes.
 */

/** Rename `from` keys to `to` keys; unknown keys are left for the schema validator. */
export function alias(args: unknown, map: Record<string, string>): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
  for (const [from, to] of Object.entries(map)) {
    if (from in out && !(to in out)) out[to] = out[from];
    if (from in out) delete out[from];
  }
  return out;
}

/**
 * Fail on a missing required argument here, with a message that lists every parameter, instead
 * of letting the schema validator name only the missing one.
 */
export function requireArgs(
  tool: string,
  args: unknown,
  params: Record<string, string>,
  required: string[],
): unknown {
  if (!args || typeof args !== "object" || Array.isArray(args)) return args;
  const given = args as Record<string, unknown>;
  const missing = required.filter((name) => given[name] === undefined);
  if (missing.length === 0) return args;
  const unknown = Object.keys(given).filter((key) => !(key in params));
  const expected = Object.entries(params)
    .map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
    .join(", ");
  throw new Error(
    `${tool}: missing required argument ${missing.map((name) => `"${name}"`).join(", ")}.` +
      (unknown.length ? ` Unknown argument ${unknown.map((key) => `"${key}"`).join(", ")}.` : "") +
      ` ${tool} takes: ${expected}.`,
  );
}

export const PATH_ALIASES: Record<string, string> = {
  file_path: "path",
  filePath: "path",
  filename: "path",
  file: "path",
  absolute_path: "path",
};

export const TEXT_ALIASES: Record<string, string> = {
  old_string: "oldText",
  new_string: "newText",
  old_str: "oldText",
  new_str: "newText",
  old: "oldText",
  new: "newText",
};
