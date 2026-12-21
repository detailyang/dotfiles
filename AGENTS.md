# Repository Guidelines

Read [global instructions](home/.agents/AGENTS.md) first.
Use [README.md](README.md) for layout, installation, and Pi usage; keep this file
focused on repository-specific constraints rather than duplicating global policy.

For curated learning references, read [knowledge/README.md](knowledge/README.md)
and only the relevant topic or card. Keep reading material separate from skills.

## Boundaries

- Unix deployment copies only Git-tracked `home/` files to the same paths under
  `$HOME`. Keep these paths stable; new untracked files are excluded from previews.
  Windows has a separate, narrower installer.
- Root `AGENTS.md` is repository-local; `home/.agents/AGENTS.md` is deployed global
  policy. `home/.codex/AGENTS.md` routes Codex to that shared policy; resolve its
  references relative to the shared file. `home/.gemini/config/AGENTS.md` must
  stay a tracked symlink to `../../.agents/AGENTS.md`, because Antigravity CLI
  (`agy`) only reads that path; `home/.gemini/GEMINI.md` stays a tracked symlink
  to `../.agents/AGENTS.md` because Gemini CLI reads that global memory file. The Orchestrator & Planner role lives in
  `home/.gemini/config/agents/orchestrator/agent.md`, not in global rules: rules
  load into subagents too, an agent prompt does not. That agent dispatches to
  stateful `pi -p` Executor sessions under `/tmp/pi-work/` through
  `run_command`, verifies their diffs itself, and stops after two repair rounds.
  The `pi` Executor has no approval prompts, so the spec must carry the writable
  scope and hard-stop rules. The `herdr` skill is user-facing pane control and
  must not become the delegation path. `home/bin/agy-orchestrator`
  is the only place that maps launches onto that agent plus
  `--dangerously-skip-permissions`, and it exports the hardcoded proxy endpoint
  plus `AGY_CLI_AUTO_COMPACT_OVERRIDE=70%` before exec because `agy` cannot
  reach its backend without the proxy. The Bash and
  Fish `agy` functions are thin adapters and must keep delegating to it.
  Preserve `.agents -> home/.agents` as a symlink, not a copied directory.
- Home Manager owns shared CLI packages, Mise owns runtimes, and Homebrew supplies
  optional macOS casks. Linux login Fish must remain a stable system executable,
  not a Nix-generation path.
- `home/.pi/pi-ybw/package.json` owns Pi resources, dependencies, and test
  commands. The local Pi package is separate from the external extensions
  installed by `--pi`.

## Editing

Check `git status --short` and `git worktree list` before editing. Isolate parallel
work in separate branches under the ignored `.worktrees/`; preserve other tasks'
checkouts and changes. Use `git ls-files` for inventories, including hidden agent
paths. Verify claims against scripts and manifests, not just help or old docs.

Keep README a short personal quick reference, not a setup tutorial.
Keep existing Bash, Fish, and TypeScript conventions. Bash automation normally
uses `set -euo pipefail`; test dispatchers may aggregate failures. Read
[the ADR index](docs/adr/README.md) and relevant accepted decisions only for
architecture-affecting work; follow its workflow before adding an ADR.

## Verification

Run from the repository root; choose checks for the changed surface.

| Surface | Command |
| --- | --- |
| Documentation | `git diff --check`; inspect local links and documented commands |
| Agent instructions and all three skill roots | `bash tests/validate.sh agents` |
| Dotfiles and installer | `make check-dotfiles` |
| Deployment or installation instructions | `./bootstrap.sh --no-pull --dry-run` |
| Pi types, inventory, and unit tests | `make check-pi` |
| Both dotfiles and Pi | `make check` |

The dotfiles groups are `shell`, `installer`, `toolchain`, `integrations`, and
`agents`; add regression checks to `tests/validate/`, not the dispatcher. Pi
collects `tests/*.test.ts` through `npm --prefix home/.pi/pi-ybw test`; do not add
per-suite npm aliases. See the README for dependency setup. For a focused Pi suite,
run `node --test tests/<name>.test.ts` from `home/.pi/pi-ybw/`.

Always pair previews with `--no-pull`. Do not validate docs by installing packages,
activating Home Manager, changing login shells, or mutating OS defaults. Static
checks and dry runs do not prove installation success. Report unavailable tools,
baseline failures, and skipped checks separately from passes.

## Agent material

Skill roots: `home/.agents/skills/`, `home/skills/`, and `home/.pi/pi-ybw/skills/`. Keep entries
short and references on demand. `name` and `description` are one-line plain YAML
strings; names match directories and are unique across roots. Update the inventory
in `tests/validate-agent-skills.py` when adding or removing workflow skills.

The Python 3.9+ standard-library validator checks metadata, inventory, local links,
and skill entry budgets: 8 KiB per SKILL.md. This is a repository budget, not a
client token limit; checks do not verify external URLs or model behavior.

## Delivery

`.gitignore` does not protect tracked files: review every tracked `home/` change
for secrets, tokens, credentials, and private hostnames, and treat SSH and
installer configuration as sensitive. In PRs, name the affected tools, the checks
run, and any host or credential impact.
