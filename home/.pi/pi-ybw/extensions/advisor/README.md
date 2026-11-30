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
4. Each answer ends with `NEXT: CONTINUE`, `NEXT: DONE`, or `NEXT: ASK_USER`.
   A missing line counts as `CONTINUE`.

A task started with `/ask` is driven by the Advisor. When the Executor stops
before the Advisor said `DONE` or `ASK_USER`, the extension sends it back with
a follow-up to report to `ask_advisor` instead of waiting for you. The
follow-up continues the same run, so the call cap still applies. The drive
ends on `DONE`, on `Esc`, at the call cap, after two ignored follow-ups, or
with `/advisor off`. After `ASK_USER`, your answer resumes it. Turning the
Advisor on with `/advisor` or `Alt+A` alone does not drive the task.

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
   `VERDICT: PASS` or `VERDICT: FAIL`. A check counts as run when quoting or
   spacing differs, or when the agent chained it as `a && b`; the report then
   names the chain whose status it shares. Long output keeps its start and end.

A reply that the extension cannot parse gets one retry with a format reminder.
`FAIL` sends the issues back, and the agent re-runs the same approved checks;
after two fix rounds the loop stops. A new prompt withdraws a pending review
request, so the next `ask_advisor` call does not wait behind it.

The extension reads each command into words and operators, not only text
patterns. Write detection follows flags, redirects, `sh -c`, and
`find -exec`, and ignores words inside quotes: `mkdir -p` is a write and
`grep "mkdir"` is not. Checks that write files, change Git history, use
`sudo`, or change shared services are dropped before approval, shown in a
warning, and reported to the advisor. The list still comes from a model, so
always read it before approving it. Reviews do not count toward `maxCalls`.

The executor footer shows no Advisor status. The advisor pane footer starts its
first line with one colored dot: green when ready, yellow while answering, and
red after an error. The mode and model stay in `/advisor`. The pane opens without focus on the first
call and stays open between calls. To take over, focus the pane, press `Esc`,
and type: the next complete answer goes back to the Executor with your steering
listed. Closing the pane is safe; the next call reopens it. Quitting or replacing
the Executor session closes it.

The pane follows the Executor's project trust decision but starts with context
files, skills, prompt templates, and other extensions disabled. Its whole system
prompt is `advisor-prompt.md`: the global `~/.pi/agent/SYSTEM.md` and a trusted
project's `.pi/SYSTEM.md` are never loaded. Missing credentials are reported
before a pane is opened.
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
