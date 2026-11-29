/**
 * A small POSIX-shell reader for commands the executor runs or the advisor
 * proposes. It is not a full parser: it splits words and operators, removes
 * quotes, and finds the program of each simple command. That is enough to tell
 * `mkdir -p build` (a write) from `grep -n "mkdir" src` (a read).
 */
export type Token = { op: string } | { word: string };

// Longest first, so `&&` is never read as two `&`.
const OPERATORS = ["&>>", "<<<", "&&", "||", ";;", ">>", ">|", "&>", ">&", "<<", "$(", "|", "&", ";", "(", ")", "<", ">", "`"];
const REDIRECTS = new Set([">", ">>", ">|", "&>", "&>>", ">&", "<", "<<", "<<<"]);
const SINKS = new Set(["/dev/null", "/dev/stdout", "/dev/stderr", "/dev/tty"]);

export function tokenize(command: string): Token[] {
  const tokens: Token[] = [];
  let word = "";
  let open = false;
  const flush = () => {
    if (open) tokens.push({ word });
    word = "";
    open = false;
  };
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]!;
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      const stop = end === -1 ? command.length : end;
      word += command.slice(index + 1, stop);
      open = true;
      index = stop;
    } else if (char === '"') {
      let cursor = index + 1;
      for (; cursor < command.length && command[cursor] !== '"'; cursor += 1) {
        if (command[cursor] === "\\" && cursor + 1 < command.length) cursor += 1;
        word += command[cursor];
      }
      open = true;
      index = cursor;
    } else if (char === "\\") {
      if (command[index + 1] !== "\n") {
        word += command[index + 1] ?? "";
        open = true;
      }
      index += 1;
    } else if (char === "\n") {
      flush();
      tokens.push({ op: ";" });
    } else if (/\s/.test(char)) {
      flush();
    } else if (char === "#" && !open) {
      const end = command.indexOf("\n", index);
      index = (end === -1 ? command.length : end) - 1;
    } else {
      const op = OPERATORS.find((candidate) => command.startsWith(candidate, index));
      if (!op) {
        word += char;
        open = true;
        continue;
      }
      // In `2>/dev/null` and `2>&1` the digit names a descriptor, not an argument.
      if (REDIRECTS.has(op) && open && /^\d+$/.test(word)) open = false;
      flush();
      tokens.push({ op });
      index += op.length - 1;
    }
  }
  flush();
  return tokens;
}

type Redirect = { op: string; target: string };
type Simple = { words: string[]; redirects: Redirect[] };
type Resolved = { name: string; args: string[]; wrappers: string[]; redirects: Redirect[] };

function simpleCommands(command: string): Simple[] {
  const commands: Simple[] = [];
  let current: Simple = { words: [], redirects: [] };
  const tokens = tokenize(command);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if ("word" in token) {
      current.words.push(token.word);
      continue;
    }
    if (REDIRECTS.has(token.op)) {
      const next = tokens[index + 1];
      if (next && "word" in next) {
        current.redirects.push({ op: token.op, target: next.word });
        index += 1;
      }
      continue;
    }
    if (current.words.length > 0 || current.redirects.length > 0) commands.push(current);
    current = { words: [], redirects: [] };
  }
  if (current.words.length > 0 || current.redirects.length > 0) commands.push(current);
  return commands;
}

const WRAPPERS = new Set(["sudo", "doas", "env", "nice", "nohup", "time", "command", "builtin", "exec", "xargs", "timeout", "stdbuf"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);

const basename = (word: string) => word.slice(word.lastIndexOf("/") + 1);

function resolve(simple: Simple): Resolved | undefined {
  const { words } = simple;
  const wrappers: string[] = [];
  let index = 0;
  while (index < words.length) {
    const word = words[index]!;
    if (/^[A-Za-z_]\w*=/.test(word)) {
      index += 1;
      continue;
    }
    const name = basename(word);
    if (!WRAPPERS.has(name)) break;
    wrappers.push(name);
    index += 1;
    // Wrapper options such as `xargs -0` or `timeout 30`.
    while (index < words.length && (words[index]!.startsWith("-") || (name === "timeout" && /^\d/.test(words[index]!)))) {
      index += 1;
    }
  }
  const name = index < words.length ? basename(words[index]!) : "";
  if (!name && wrappers.length === 0 && simple.redirects.length === 0) return undefined;
  return { name, args: words.slice(index + 1), wrappers, redirects: simple.redirects };
}

/** Every simple command, including scripts passed to `sh -c`, `eval`, and `find -exec`. */
function walk(command: string, depth = 0): Resolved[] {
  const found: Resolved[] = [];
  for (const simple of simpleCommands(command)) {
    const resolved = resolve(simple);
    if (!resolved) continue;
    found.push(resolved);
    if (depth >= 3) continue;
    const { name, args } = resolved;
    const scriptAt = SHELLS.has(name) ? args.findIndex((arg) => /^-[a-z]*c$/.test(arg)) : -1;
    if (scriptAt !== -1 && args[scriptAt + 1]) found.push(...walk(args[scriptAt + 1]!, depth + 1));
    if (name === "eval") found.push(...walk(args.join(" "), depth + 1));
    if (name === "find") {
      args.forEach((arg, start) => {
        if (!/^-(exec|execdir|ok|okdir)$/.test(arg)) return;
        const end = args.findIndex((word, at) => at > start && (word === ";" || word === "+"));
        const inner = args.slice(start + 1, end === -1 ? undefined : end).filter((word) => word !== "{}");
        const nested = resolve({ words: inner, redirects: [] });
        if (nested) found.push(nested);
      });
    }
  }
  return found;
}

/** The subcommand after global options such as `git -C dir` or `npm --prefix x`. */
function subcommand(args: string[]): { sub: string; rest: string[] } {
  let index = 0;
  while (index < args.length && args[index]!.startsWith("-")) {
    index += ["-C", "-c", "--git-dir", "--work-tree", "--prefix", "--cwd", "--dir", "--filter"].includes(args[index]!) ? 2 : 1;
  }
  return { sub: args[index] ?? "", rest: args.slice(index + 1) };
}

const FILE_WRITERS = new Set([
  "rm", "rmdir", "unlink", "mv", "cp", "mkdir", "touch", "ln", "chmod", "chown", "chgrp", "truncate", "dd", "tee", "patch", "shred",
]);
const GIT_WRITES = new Set([
  "apply", "am", "checkout", "switch", "restore", "reset", "stash", "merge", "rebase", "cherry-pick", "revert", "pull", "clean", "mv", "rm",
]);
const PACKAGE_WRITES: Record<string, ReadonlySet<string>> = {
  npm: new Set(["install", "i", "ci", "add", "update", "uninstall", "remove", "rm"]),
  pnpm: new Set(["install", "i", "add", "update", "remove", "rm"]),
  yarn: new Set(["install", "add", "upgrade", "remove"]),
  bun: new Set(["install", "i", "add", "update", "remove", "rm"]),
  pip: new Set(["install", "uninstall"]),
  pip3: new Set(["install", "uninstall"]),
  cargo: new Set(["add", "install", "remove", "update"]),
  go: new Set(["get"]),
};

function redirectWrites({ op, target }: Redirect): boolean {
  if (op.startsWith("<")) return false;
  // `2>&1` and `>&2` duplicate a descriptor.
  if (op === ">&" && /^(\d+|-)$/.test(target)) return false;
  return !SINKS.has(target) && !target.startsWith("/dev/fd/");
}

function writes(command: Resolved): boolean {
  if (command.redirects.some(redirectWrites)) return true;
  const { name, args } = command;
  if (FILE_WRITERS.has(name)) return true;
  if (name === "sed") return args.some((arg) => /^-[A-Za-z]*i/.test(arg) || arg.startsWith("--in-place"));
  if (name === "perl") return args.some((arg) => /^-[A-Za-z]*i/.test(arg));
  if (name === "find") return args.includes("-delete");
  if (name === "curl") return args.some((arg) => /^-[A-Za-z]*[oO]/.test(arg) || /^--(output|remote-name)/.test(arg));
  if (name === "wget") return !args.includes("--spider") && !args.some((arg, at) => /^-[A-Za-z]*O-$/.test(arg) || (/^-[A-Za-z]*O$/.test(arg) && args[at + 1] === "-"));
  const { sub, rest } = subcommand(args);
  if (name === "git") return GIT_WRITES.has(sub) && !(sub === "stash" && /^(list|show)$/.test(rest[0] ?? ""));
  if (name === "python" || name === "python3") return /^-m$/.test(args[0] ?? "") && args[1] === "pip" && PACKAGE_WRITES.pip!.has(args[2] ?? "");
  return PACKAGE_WRITES[name]?.has(sub) ?? false;
}

/** True when a command likely changes workspace files: an edit, a move, an install, or a redirect. */
export function writesWorkspace(command: string): boolean {
  return walk(command).some(writes);
}

const SYSTEM_COMMANDS = new Set([
  "sudo", "doas", "su", "shutdown", "reboot", "halt", "poweroff", "kill", "pkill", "killall", "systemctl", "launchctl",
]);
const SHARED_SUBCOMMANDS: Record<string, ReadonlySet<string>> = {
  git: new Set(["push", "commit", "tag", "reset", "clean", "rebase", "filter-branch", "update-ref", "gc", "prune"]),
  npm: new Set(["publish", "unpublish", "deprecate"]),
  pnpm: new Set(["publish"]),
  yarn: new Set(["publish"]),
  bun: new Set(["publish"]),
  docker: new Set(["rm", "rmi", "kill", "stop", "push", "prune", "system", "volume"]),
  podman: new Set(["rm", "rmi", "kill", "stop", "push", "prune", "system", "volume"]),
  kubectl: new Set(["delete", "apply", "create", "patch", "replace", "scale", "edit", "drain", "cordon", "rollout"]),
  terraform: new Set(["apply", "destroy", "import", "taint"]),
  tofu: new Set(["apply", "destroy", "import", "taint"]),
  helm: new Set(["install", "upgrade", "uninstall", "delete", "rollback"]),
};
const SQL_DESTRUCTIVE = /\b(?:drop\s+(?:table|database|schema)|truncate\s+table|delete\s+from)\b/i;

function destructive(command: Resolved): boolean {
  const { name, args, wrappers } = command;
  if (wrappers.some((wrapper) => SYSTEM_COMMANDS.has(wrapper)) || SYSTEM_COMMANDS.has(name) || name.startsWith("mkfs")) return true;
  const { sub, rest } = subcommand(args);
  if (SHARED_SUBCOMMANDS[name]?.has(sub)) return true;
  if (name === "git" && sub === "branch") return rest.some((arg) => /^(-[dDmMf]|--delete|--move|--force)$/.test(arg));
  // `gh pr merge`, `gh issue close`, `gh release create`.
  if (name === "gh") return /^(merge|create|close|delete|edit|comment|review)$/.test(rest[0] ?? "");
  if (name === "curl") {
    return args.some((arg, at) => (/^(-X|--request)$/.test(arg) && !/^(GET|HEAD)$/i.test(args[at + 1] ?? ""))
      || /^(-d|-F|-T|--data.*|--form|--upload-file)$/.test(arg));
  }
  return false;
}

/**
 * An acceptance check must only read: anything that writes files, changes
 * history, or touches shared services is unsafe. SQL is matched in the raw
 * text because it usually sits inside a quoted argument.
 */
export function unsafeCheck(command: string): boolean {
  if (SQL_DESTRUCTIVE.test(command)) return true;
  return walk(command).some((resolved) => writes(resolved) || destructive(resolved));
}

/** A command as comparable tokens, so quoting and spacing differences do not matter. */
function signature(tokens: readonly Token[]): string {
  return tokens.map((token) => ("word" in token ? `w:${token.word}` : `o:${token.op}`)).join("\u0000");
}

/** How `ran` covered `check`: exactly, as one step of a chain such as `a && b`, or not at all. */
export function checkCoverage(ran: string, check: string): "exact" | "within" | undefined {
  const wanted = tokenize(check);
  if (wanted.length === 0) return undefined;
  const actual = tokenize(ran);
  if (signature(actual) === signature(wanted)) return "exact";
  const target = signature(wanted);
  let step: Token[] = [];
  for (const token of [...actual, { op: ";" }]) {
    if ("op" in token && [";", "&&", "||"].includes(token.op)) {
      // `npm test 2>&1 | tail -20` still ran the check.
      const cut = step.findIndex((part) => "op" in part && (part.op === "|" || REDIRECTS.has(part.op)));
      if (signature(cut === -1 ? step : step.slice(0, cut)) === target) return "within";
      step = [];
    } else {
      step.push(token);
    }
  }
  return undefined;
}
