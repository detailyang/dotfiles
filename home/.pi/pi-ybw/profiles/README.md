# Execution profiles

Two launchers start Pi in a fixed working style. Plain `pi` never loads this
directory: it sits outside `extensions/`, so Pi's package discovery skips it, and
only the launchers add it with `-e`. The profile is fixed for the whole process;
there is no mode switch.

| Command | Session model | Tools the model sees | Sessions |
| --- | --- | --- | --- |
| `pi` | your default | Pi's tools | Pi's default |
| `pi-advisor` | your default, never changed | Pi's tools + `ask_advisor` | `~/.pi/agent/sessions-advisor` |
| `pi-orchestrator` | coordinator model for new sessions | `read`, `grep`, `find`, `ls`, `codemode` + `delegate_executor`, `manage_executors` | `~/.pi/agent/sessions-orchestrator` |

All other arguments pass through, so `-p`, `--mode json|rpc`, `-c`, and `-r`
work as in `pi`. An explicit `--session-dir` or `--no-session` replaces the
profile's session directory. `pi-orchestrator` adds `--model` only for a new
session with no `--model`, `--provider`, or `--models`; a resumed session keeps
its recorded model.

| Input | Effect |
| --- | --- |
| `/profile` | Show the profile, models, limits, checks, and prompt files. |
| `/profile prompts` | Print the prompts as the models receive them, variables filled in. |
| `/profile reload` | Reload `~/.pi/agent/profiles/config.json` in place without restarting Pi. |
| `/advisor <question>` | (`pi-advisor`) Consult the advisor directly without going through the executor model. |
| `/executors` | (`pi-orchestrator`) Open an executor's conversation: this session's, or an earlier one read-only. |
| `/warm [on\|off\|status]` | (`pi-orchestrator`) Toggle or inspect coordinator prompt cache warming (on by default, 5m TTL). |

## pi-advisor

`ask_advisor` sends one request to the advisor model: a char-budgeted summary of
the session (preserving completed earlier advisor consultations), the evidence
the agent passes, and the question. The request declares no tools, so the
advisor only decides and plans. It refuses when the advisor model is the session
model, automatically retries transient provider errors (`429`/overloaded/`5xx`),
shrinks context once on `context_too_long`, flags truncated (`length`) outputs,
and nudges the executor once if it hits consecutive tool failures without
consulting the advisor. A failure returns an error the agent must report rather
than a silent empty answer.

The dock below the editor shows each consultation. The editor border shows
how many calls the advisor has used. At an empty prompt, press `↓` then
`Enter` to see the question and streaming answer. Press `x` twice in that
view to stop it. When the advisor finishes, the transcript shows a summary
and the first line of the answer. Expand it for the full answer.

## pi-orchestrator

The session model coordinates: it reads, plans, delegates, and reviews. Write
tools are hidden, and a `tool_call` guard blocks any tool outside the allowlist,
including calls from codemode scripts.

`delegate_executor` runs a task in a full Pi session of its own, on the executor
model. The default edit tools are `read`, `bash`, `edit`, and `write`. The executor
loads no extensions, skills, prompt templates, or context files. Its prompt
tells it to read the workspace `AGENTS.md` or `CLAUDE.md` first. It edits the
same workspace as the coordinator. `mode: "readonly"` gives it read and search
tools and skips verification. Either mode can also use `codemode` when enabled.

Each result describes the changes and the checks that ran.

- `touchedFiles` lists paths that `edit` and `write` changed; no Git is needed.
- `shellUsed` warns that `bash` may have changed other files.
- `verified` needs every named check to pass; any failed check makes the
  result `failed` whatever the executor reported; no checks means
  `not_independently_verified`.

Several `delegate_executor` calls in one message run in parallel, up to
`executor.maxParallel` (default 4); more wait in a queue. The executors share
the workspace, so the coordinator is told to give parallel tasks disjoint
files, and:

- checks wait until every running executor has finished, then run once on the
  combined result; parallel results reuse that run instead of repeating it;
- a result names files that a concurrent executor also wrote, and says when a
  concurrent executor used the shell.

A call blocks until its result is ready. With `background: true` it returns at
once and the result arrives later as a message that starts a coordinator turn;
in `-p` and JSON mode Pi waits for background executors before it exits.

By default the executor has no turn limit or overall timeout. The idle timeout
is 15 minutes. When configured, `executor.maxTurns` asks the executor to wrap
up and stops it three turns later. `executor.timeoutMs` stops it outright.
Escape cancels blocking executors and their checks. Changes stay in the
workspace. Pi stops any remaining executors when it exits.

### Task board

Use `manage_executors` to create tasks and `delegate_executor` to run them.
The board is saved on the coordinator's session branch. For example, create
these two tasks in order with `manage_executors`.

```json
{ "action": "task_create", "taskId": "T1", "title": "Fix parser", "files": ["src/parser/"] }
```

```json
{ "action": "task_create", "taskId": "T2", "title": "Add parser tests", "dependsOn": ["T1"] }
```

Delegate T1 with `taskId: "T1"` and a self-contained `task`. The result lists
newly unblocked tasks. Use `task_list` to see the full plan and ready work,
or `task_update` to change status, files, owner, or notes.

- A task needs completed prerequisites and can have one queued, running, or
  checking executor at a time. The coordinator can retry it after that run ends.
  An unknown or blocked task id returns an error before a session starts.
- Edits inherit the task's `files`. A nonempty list on the delegation overrides
  them for that run. Overlapping declared paths run in sequence. Relative paths
  resolve from the workspace. The prompt includes the scope, and the result
  flags writes outside it by `edit` or `write`. Shell changes can escape tracking.
- Without a `taskId`, delegate directly. A standalone edit can still declare
  `files` to coordinate with other editors.

### Live surfaces

A blocking delegation draws one card in the transcript, the way any tool call
does, once the executor has finished:

```
 ✓ Executor  Add parser tests · 6 tool uses · 68.4k token · 91.0s
   ⎿  Verified · checks test ✓
```

`ctrl+o` expands the card to the report, the written files, and each check.

The dock below the editor shows both blocking and background executors.
The editor border shows task progress. Each task groups its executors, with
standalone runs below the board. The right column shows token use.

```
  ✓ T1  Inspect parser                                    done
  ● T2  Fix parser
  ┃ › ● Handle escapes   editing…                         4.2k
  ○ T3  Add tests                                waiting on T2
  ● Review docs RO       reading…                         1.3k
```

`RO` marks a read-only run. On narrow screens, `← T2 +1` means the task
needs T2 and one other prerequisite. Long boards fold older completed tasks
and scroll with the selection. If the selected row expires, focus returns to
the prompt.

| Key | Effect |
| --- | --- |
| `↓` / `←` at an empty prompt | Select the first executor. |
| `↑` / `↓` | Move between executors, skipping task headings. |
| `Enter` | Open the selected conversation. |
| `x` | Stop the selected executor immediately. |
| `Esc` or `↑` at the first executor | Return to the prompt. |

The conversation overlay shows the task, the executor's replies as Markdown, and
each tool call drawn by Pi's own renderer, and follows new output until you
scroll. It stays open when the executor finishes.

| Key | Effect |
| --- | --- |
| `Enter` | Type a message the executor reads before its next model call. |
| `x` twice | Stop this executor. |
| `ctrl+o` | Expand or collapse tool output. |
| `↑↓`, `PgUp/PgDn`, `g`/`G` | Scroll. |
| `Esc` | Close; the executor keeps running. |

A background executor's result arrives as one message when the coordinator's
turn ends, so several that finish together arrive as one. In `-p` and JSON mode
the result is handed to one more turn before Pi exits.

### Saved conversations

As in pi-subagents, each executor's conversation is saved as a Pi session file
in the coordinator's session directory, its header naming the coordinator's
session as its parent. The result names it once:

```
transcript: ~/.pi/agent/sessions-orchestrator/2026-…_01a2….jsonl
resume handle: 01a2…
```

When an executor finishes, a `pi-orchestrator:record` entry in the coordinator's
session keeps its label, outcome, the first 8 KB of its report, and the session
file. Ten minutes after it finishes the live record is dropped; the entry and
the file stay. So after a restart, `-c`, or `/resume`, `/executors` lists:

- **This session**: live executors, steerable while they run.
- **Earlier**: recorded ones, opened read-only from their session file. If
  persistence was off or the file is gone, it shows the outcome and report.

`delegate_executor` with `resume: "<handle or unique prefix>"` continues an
earlier executor with its whole conversation; `task` is the follow-up. A
conversation another coordinator session owns (after `/fork`) is forked rather
than appended to. Each resumed run has its own turn and time limits and records
a new entry. Session files are never deleted for you.

Set `orchestrator.executor.persistSession` to `false` to keep executors in
memory, as before: nothing is saved, and only the entry's outcome and report
survive.

## Prompts

Each role's prompt is a Markdown file with YAML frontmatter, as in an agy
`agent.md`, in Pi's agent dir: `~/.pi/agent/profiles/<role>/agent.md` (or under
`PI_CODING_AGENT_DIR`). The repository keeps them in
[`home/.pi/agent/profiles/`](../../agent/profiles), and `./bootstrap.sh` deploys
them. The body is the role's own system prompt:

| File | Body |
| --- | --- |
| [`orchestrator/agent.md`](../../agent/profiles/orchestrator/agent.md) | The coordinator's section; the coordinator has no session of its own. |
| [`executor/agent.md`](../../agent/profiles/executor/agent.md) | The executor's system prompt. |
| [`advisor/agent.md`](../../agent/profiles/advisor/agent.md) | The advisor's system prompt. |

| Frontmatter key | Use |
| --- | --- |
| `name` | The role's name; documentation only. |
| `description` | The tool description: `delegate_executor` (executor) or `ask_advisor` (advisor). |
| `snippet` | The tool's one-line `promptSnippet`. |
| `wrapUp` | Executor only: the message sent at `maxTurns`. |
| `section` | Advisor only: the rules added to the calling agent's system prompt. |

Text anywhere may use `{{checks}}`, `{{maxParallel}}`, `{{maxCallsPerTurn}}`,
`{{workspace}}`, and `{{model}}` (the executor's model in the executor file, the
advisor's in the advisor file, the session model in the coordinator's). They are
replaced literally; an unknown name warns at startup and stays as written.

The files are read again when they change, at the next prompt or executor run,
so an edit needs no restart. A missing or unreadable file, bad frontmatter, or
an empty body warns once at startup with the path. Without its body the executor
or the advisor refuses to run (`prompt file missing: <path>`); a missing
`section`, `snippet`, or `wrapUp` is simply left out.

The repository is the source: edit `home/.pi/agent/profiles/`, commit, and run
`./bootstrap.sh`, which backs up the files it replaces.

## Configuration

`~/.pi/agent/profiles/config.json`. Models use the names from `pi --list-models`, so
custom providers, model groups, and OAuth work through Pi's own registry.

```json
{
  "advisor": { "model": "magpie/group/opus", "thinking": "high", "maxCallsPerTurn": 3 },
  "orchestrator": {
    "coordinator": { "defaultModel": "magpie/group/opus", "thinking": "high" },
    "executor": { "model": "magpie/group/deepseek", "thinking": "medium", "maxTurns": 0, "maxParallel": 4 }
  },
  "verification": { "commands": {} }
}
```

| Setting | Default |
| --- | --- |
| `advisor.maxOutputTokens` / `advisor.contextChars` | 16384 / 24000 |
| `advisor.maxCallsPerSession` | 0 (unlimited) |
| `advisor.maxRetries` / `advisor.nudgeAfterFailures` | 2 / 2 |
| `advisor.timeoutMs` | 600000 |
| `orchestrator.coordinator.allowedTools` | `read`, `grep`, `find`, `ls`, `codemode` |
| `orchestrator.coordinator.cacheWarm` | `true` |
| `orchestrator.coordinator.cacheWarmTtlSec` | 300 |
| `orchestrator.coordinator.cacheWarmMaxActiveSec` | 5400 |
| `orchestrator.executor.timeoutMs` | 0 (unlimited) |
| `orchestrator.executor.idleTimeoutMs` | 900000 |
| `orchestrator.executor.persistSession` | `true` |
| `verification.defaultTimeoutMs` / `verification.maxOutputChars` | 300000 / 8000 |
| `verification.gitContext` | `off` (set to `auto` to attach a short `git status`) |

Invalid values fall back to the default with a warning at startup.

On Pi 1.8 and later, advisor and executor usage goes to `pi.appendUsage()`; on
Pi 1.7 the tool result carries it. Either way the session totals count it exactly
once, so the footer shows what profile calls cost.

## Verification commands

Nothing needs configuring. For a trusted project the profile reads the checks
the project already declares:

| Source | Ids |
| --- | --- |
| `package.json` `scripts` | `test`, `typecheck`, `lint` (npm, pnpm, yarn, or bun from the lockfile) |
| `Makefile` | `test`, `check` |
| `Cargo.toml` | `test` → `cargo test` |
| `go.mod` | `test` → `go test ./...` |

Detection is limited to trusted projects because those commands are part of the
repository. A copy of a cloned repo cannot run its own scripts until you trust
it.

A delegation that omits `verify` runs every available check, so the normal case
is "delegate the change" with no check names at all; naming ids narrows it.

Explicit configuration overrides detection and adds what it misses; both places
are optional:

- `~/.pi/agent/profiles/config.json` for checks that work in every project.
- `<project>/.pi/pi-profiles.json` for that project. Project ids override user
  ids, and load only after you trust the project.

Checks are argv arrays (`["make", "test"]`, `["cargo", "test"]`, `["go", "test",
"./..."]`) run without a shell, and the model can only name them by id, so a
read-only coordinator cannot smuggle a command through verification.

A `verify` id that is not configured is reported as unresolved together with the
ids this workspace does allow, so the coordinator can ask instead of assuming.
With no checks, a delegation is reported as `not_independently_verified`.

## Files

- [`launcher.mjs`](launcher.mjs) builds pi's argv; [`bin/`](bin) holds the two
  entry scripts that `~/bin/pi-advisor` and `~/bin/pi-orchestrator` run.
- [`advisor.ts`](advisor.ts) and [`orchestrator.ts`](orchestrator.ts) are the
  profile extensions.
- [`core/`](core) holds config, the prompt loader, the advisor cap, usage, the advisor and executor runtimes,
  the executor registry, the workspace gate, and the verifier.
- [`ui/`](ui) holds the tool card text, [the dock](ui/fleet.ts), and the
  conversation overlay.

Tests: `tests/profiles-*.test.ts`. The host test runs the real `pi` CLI offline
against a scripted provider.
