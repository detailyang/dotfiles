# Advisor

Pairs the working agent (the Executor) with a read-only Advisor in a right-hand
Herdr or Rex pane. The Advisor runs a model you choose, sees the Executor's recent
session, and can only `read`, `grep`, `find`, and `ls`.

| Input | Effect |
| --- | --- |
| `/ask <question>` | Enable the Advisor for one run and have the agent consult it. |
| `/advisor` | Menu: on, once, off, model and thinking, pane width, close pane. |
| `/advisor on\|once\|off` | Set the mode directly. |
| `Alt+A` | Toggle on and off. |

The mode always starts `off`; the `ask_advisor` tool exists only while the
Advisor is on. `once` turns off after one completed run. The agent may call the
Advisor at most 5 times per run.

The pane opens without focus on the first call and stays open between calls. To
take over, focus the pane, press `Esc`, and type: the next complete answer goes
back to the Executor with your steering listed. Closing the pane is safe; the next
call reopens it. Quitting or replacing the Executor session closes it.

The pane starts with project trust off and with skills, prompt templates, MCP,
and other extensions disabled, so it cannot pick up project hooks.

`~/.pi/agent/advisor.json` stores `provider`, `modelId`, `thinking`, and
`splitRatio`. Without a model it uses the Executor's current model.
Requests and answers pass through a private `mkdtemp` directory under `/tmp`,
which is removed on exit; directories left by crashed executors are pruned at the
next start.
