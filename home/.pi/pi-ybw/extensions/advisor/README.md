# Advisor

Pairs the working agent (the Executor) with a read-only Advisor in a right-hand
Herdr or Rex pane. The Advisor runs a model you choose, sees the Executor's recent
session, and can only `read`, `grep`, `find`, and `ls`.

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

## Final review

When the advisor is on, its pane is open, and a run changed files (including a
successful bash write), the advisor accepts the work in two steps once the agent
stops. The review runs in the background, so it does not hold the settled event
open:

1. **Checks.** The advisor receives the task, the agent's summary, the files the
   run changed, and the commands it already ran. It replies with at most five
   verification commands in one `sh` block, or a verdict if the evidence already
   proves the task.
2. **Approval and verdict.** The Executor shows you the exact command list and
   asks for confirmation before running it. It then reports each exit status and
   output, and the advisor replies `VERDICT: PASS` or `VERDICT: FAIL`.

`FAIL` sends the issues back, and the agent re-runs the same approved checks;
after two fix rounds the loop stops. Obvious destructive commands are refused,
but the command list comes from a model: always read it before approving it.
Reviews do not count toward `maxCalls`.

The Executor footer does not show an Advisor status; the mode and model stay in
`/advisor` and in the advisor pane's own footer. The pane opens without focus on
the first call and stays open between calls. To take over, focus the pane, press `Esc`, and type: the next
complete answer goes back to the Executor with your steering listed. Closing the
pane is safe; the next call reopens it. Quitting or replacing the Executor
session closes it.

The pane follows the Executor's project trust decision but starts with context
files, skills, prompt templates, and other extensions disabled. Its system prompt
is pinned to `~/.pi/agent/SYSTEM.md`, so it does not load project instructions or
hooks. Missing credentials are reported before a pane is opened.
The Advisor sees the Executor transcript and can read any file your user can
read; requests go to the provider you selected, which may differ from the
Executor's provider.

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
