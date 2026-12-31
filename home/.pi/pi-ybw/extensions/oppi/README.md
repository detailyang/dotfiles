# oppi

A maintained fork of [huggingface/oppi](https://github.com/huggingface/oppi) (Apache-2.0,
see [ATTRIBUTION.md](ATTRIBUTION.md)): Pi's four tools rebuilt from the Harness Leaderboard
trajectory findings.

| Change | Why |
| --- | --- |
| bash output goes to a file, not a pipe | A background job that keeps the descriptor can neither block the call nor die of SIGPIPE when it returns. |
| Every bash call has a timeout (300 s) | One command with no limit can spend the whole session budget. The result says what happened and how to get more time. |
| On timeout: SIGINT to the group, then SIGKILL only the foreground | Background servers survive a timeout on Linux, where the inherited SIGINT mask is readable. |
| Long output keeps 1/3 head and 2/3 tail | The first error is in the head as often as the last error is in the tail. The marker gives line numbers and the saved full output. |
| Output is windowed on disk past the budget | A 1 GB log costs a bounded amount of memory, and the model still sees both ends. |
| Carriage-return progress frames collapse | Each line keeps only its last frame. |
| Images are named by path | The model stops guessing which image is which. |
| edit returns the changed lines | A bare "success" causes re-reads; the diff does not. |
| write says what it wrote | Same reason: the result answers the obvious follow-up question. |
| Argument aliases (`file_path`, `cmd`, `old_string`, ...) | Models from other harnesses keep their habits. A missing argument names every parameter the tool takes. |

Pi's own `read`, `edit`, and `write` implementations do the work; only their arguments,
descriptions, and results change. The `bash` tool is replaced outright, because the timeout
and output behavior live in the spawn path. `grep`, `find`, `ls`, and `codemode` are untouched.

## Settings

| Variable | Default | Effect |
| --- | --- | --- |
| `OPPI_BASH_TIMEOUT` | `300` | Seconds before a bash call is stopped unless it passes `timeout`. |
| `OPPI_MAX_OUTPUT_CHARS` | `12000` | Model-facing output budget for one bash call. |
| `OPPI_OUTPUT_DIR` | `$TMPDIR/oppi-output` | Where per-run logs and saved full outputs go. |
| `OPPI_TOOLS` | on | `off` stops the tools from replacing Pi's own. |
| `OPPI_PROMPT` | `off` | `append` adds the operating notes after Pi's prompt; `full` replaces the prompt with oppi's standalone one. |

## Differences from upstream

- The prompt is opt-in. Oppi's prompt replaces Pi's, which would drop skills, project
  instructions, and the tool list this setup relies on. `append` keeps all of that and adds
  only the timeout, background-job, and output rules.
- `full` is for harness runs that want oppi's four-tool surface exactly; it hides every other
  tool, including `grep`, `find`, `ls`, and `codemode`.
- Pi's `edit` parameter schema is kept instead of upstream's shorter copy, so a Pi update
  that changes the schema keeps working.
- Tool definitions are rebuilt per working directory, so `/cwd` changes and worktrees use the
  right base path and `shellPath` setting.
- `OPPI_TOOLS` and `OPPI_PROMPT` are new; upstream has no per-feature switches.
- The bash tool keeps Pi's `outputSchema` and `structuredContent` (`output`, `truncated`,
  `full_output_path`, `exit_code`, `wall_time_seconds`), so `codemode` scripts that call
  `tools.bash(...)` see the same fields they saw before.

Linux reads `/proc/<pid>/status` to tell a background job (SIGINT inherited as ignored) from a
foreground command that installed a handler. Elsewhere there is no portable way to ask, so a
timeout stops the whole group and a background server may stop with it; the result says so.
