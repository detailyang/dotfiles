# Advisor

Pairs the working agent (the Executor) with a read-only Advisor in a right-hand
Herdr or Rex pane. The Advisor runs a model you choose, sees the Executor's recent
session, and can only `read`, `grep`, `find`, and `ls`.

| Input | Effect |
| --- | --- |
| `/ask <question>` | Enable the Advisor for one run and have the agent consult it. |
| `/advisor` | Menu: on, off, model and thinking, pane width, limits, close. |
| `/advisor on\|off` | Set the mode directly. `once` is accepted as `on`. |
| `Alt+A` | Toggle on and off. |

The mode always starts `off` and the `ask_advisor` tool exists only while the
Advisor is on. `/ask` turns it on and leaves it on: a task spans many runs, so the
Advisor stays available until `/advisor off` or `Alt+A`. Calls per run are capped
(5 by default), so leaving it on does not allow unbounded calls in one turn.

## Final review

When the advisor is on, its pane is open, and a run edited files, the advisor
accepts the work in two steps once the agent stops:

1. **Checks.** The advisor receives the task, the agent's summary, the files the
   run changed, and the commands it already ran. It replies with at most five
   non-destructive commands in one `sh` block, or a verdict if the evidence
   already proves the task.
2. **Verdict.** The agent runs those commands and reports each exit status and
   output. The advisor then replies `VERDICT: PASS` or `VERDICT: FAIL`.

`FAIL` sends the issues back, and the agent re-runs the same checks; after two fix
rounds the loop stops. Checks that write, delete, deploy, or reset are refused, so
only read-only verification runs. Reviews do not count toward `maxCalls`.

The pane opens without focus on the first call and stays open between calls. To
take over, focus the pane, press `Esc`, and type: the next complete answer goes
back to the Executor with your steering listed. Closing the pane is safe; the next
call reopens it. Quitting or replacing the Executor session closes it.

The pane starts with project trust off and with skills, prompt templates, MCP,
and other extensions disabled, so it cannot pick up project hooks. Missing
credentials are reported before a pane is opened.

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

Requests and answers pass through a private `mkdtemp` directory under `/tmp`,
which is removed on exit; directories left by crashed executors are pruned at the
next start. The Advisor writes a heartbeat every two seconds, so a reused process
id cannot make a dead pane look alive.

Herdr is tested end to end. Rex support follows the documented CLI but is not
verified: this repository cannot run the Rex terminal, so a Rex pane may outlive a
killed Advisor until its process exits.
