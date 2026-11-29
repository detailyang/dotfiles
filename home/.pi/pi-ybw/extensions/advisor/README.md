# Advisor

Pairs the working agent (the Executor) with an Advisor in a right-hand Herdr or
Rex pane. The Advisor runs a stronger model you choose, keeps one long-running
conversation, and sees the Executor's recent session. It runs no tools: it makes
the decision and writes the plan, and the Executor gathers evidence, implements,
and reports back.

| Input | Effect |
| --- | --- |
| `/ask <question>` | Enable the Advisor for the task and have the agent consult it. |
| `/advisor` | Menu: on, off, model and thinking, pane width, limits, close. |
| `/advisor on\|off` | Set the mode directly. `once` is accepted as `on`. |
| `Alt+A` | Toggle on and off. |

The mode always starts `off` and the `ask_advisor` tool exists only while the
Advisor is on. `/ask` turns it on and leaves it on: a task spans many runs, so the
Advisor stays available until `/advisor off` or `Alt+A`. Calls per run are capped
(8 by default), so leaving it on does not allow unbounded calls in one turn.

## Consulting loop

1. The Executor calls `ask_advisor` at a key decision or when stuck. It puts the
   code excerpts (`path:line`), exact errors, and command output in `evidence`.
2. The Advisor replies with a **Decision**, a **Plan** the Executor can carry out
   alone, and what to **Report back**. If evidence is missing, it names the file,
   pattern, or command to collect instead of guessing.
3. The Executor carries out the plan, then calls `ask_advisor` again with the
   results in `evidence`. Later rounds send only the transcript since the last
   answer, so the Advisor's conversation keeps the context.

## Final review

When the advisor is on, its pane is open, and a run changed files (including a
successful bash write), the advisor accepts the work in two steps once the agent
stops. The review runs in the background, so it does not hold the settled event
open:

1. **Checks.** The advisor receives the task, the agent's summary, the files the
   run changed, and the commands it already ran. It replies with at most five
   verification commands in one `sh` block, or a verdict if the evidence already
   proves the task. A verdict only counts when there is no command block, so a
   `VERDICT:` token inside a command or prose cannot skip the checks.
2. **Approval and verdict.** The Executor shows you the exact command list and
   asks for confirmation before running it. It then reports each approved check
   with its exit status and output (or `NOT RUN`), and the advisor replies
   `VERDICT: PASS` or `VERDICT: FAIL`.

`FAIL` sends the issues back, and the agent re-runs the same approved checks;
after two fix rounds the loop stops. Obvious destructive commands are filtered
out before approval, shown in a warning, and reported to the advisor as dropped;
the command list still comes from a model, so always read it before approving
it. Reviews do not count toward `maxCalls`.

The Executor footer does not show an Advisor status; the mode and model stay in
`/advisor` and in the advisor pane's own footer. The pane opens without focus on
the first call and stays open between calls. To take over, focus the pane, press `Esc`, and type: the next
complete answer goes back to the Executor with your steering listed. Closing the
pane is safe; the next call reopens it. Quitting or replacing the Executor
session closes it.

The pane follows the Executor's project trust decision but starts with context
files, skills, prompt templates, and other extensions disabled. Its system prompt
is always pinned: a copy of `~/.pi/agent/SYSTEM.md` when it exists, otherwise a
minimal advisor prompt. A trusted project's `.pi/SYSTEM.md` is therefore never
loaded. Missing credentials are reported before a pane is opened.
The Advisor starts with `--no-tools`, and its extension blocks any tool call.
It sees the Executor transcript and the evidence the Executor sends; requests go
to the provider you selected, which may differ from the Executor's provider.

`~/.pi/agent/advisor.json` stores the chosen model, thinking level, pane width,
and limits:

| Key | Default | Range |
| --- | --- | --- |
| `provider`, `modelId` | Executor's model | — |
| `thinking` | `high` | model-supported levels |
| `splitRatio` | `0.5` | 0.2–0.8 |
| `maxCalls` | `8` | 1–20 |
| `timeoutSeconds` | `1800` | 30–3600 |
| `queueWaitSeconds` | `120` | 0–600 |
| `contextChars` | `24000` | 2000–50000 |

`/advisor` → Limits edits the numeric ones. The mode is never saved.

Requests and answers pass through a private `mkdtemp` directory under the
system temporary directory, which is removed on exit; directories left by
crashed executors are pruned at the next start without touching a live executor's
bridge. The Advisor writes a heartbeat every two seconds; when it is stale, the
executor checks the OS process start time, so a laptop suspend does not look like
death and a reused process id does not make a dead pane look alive.

Herdr is tested end to end. Rex support follows the documented CLI but is not
verified: this repository cannot run the Rex terminal, so a Rex pane may outlive a
killed Advisor until its process exits.
