# dotfiles

Personal configs for macOS, Linux, WSL, and Windows.

## Install

```bash
./bootstrap.sh --no-pull --dry-run
./bootstrap.sh --no-pull
./bootstrap.sh --no-pull --home-manager  # requires Nix with Flakes
```

Only tracked `home/` files deploy to `$HOME`; replacements are backed up under
`~/.dotfiles-backup-*`. Installation can change the login shell, system timezone,
and macOS defaults. On macOS it also disables the AirDrop, Handoff, and AirPlay
advertisements behind AWDL, takes `awdl0` down, and installs the LaunchDaemon
that keeps it down across reboots and reconnects; `mac-wifi-latency revert`
undoes all of that and `mac-wifi-latency measure` samples the gateway spread.
More options: `./bootstrap.sh --help`.

Windows: `.\bootstrap.ps1 -NoPull -Verbose`.

## Pi

Requires Pi and the Node.js version specified in [home/.pi/pi-ybw/package.json](home/.pi/pi-ybw/package.json).

```bash
npm --prefix home/.pi/pi-ybw ci
pi install "$(pwd)/home/.pi/pi-ybw"
```

`/help` lists commands; `/diff-view` configures diff display.
The [footer](home/.pi/pi-ybw/extensions/footer/README.md) adapts to phone and
desktop widths; `/footer` restores Pi's default.
[`/gsc`](home/.pi/pi-ybw/extensions/gsc/README.md)
guides you through GSC data and business context, then prioritizes SEO content work.
[`/continue 2h`](home/.pi/pi-ybw/extensions/continue/README.md) sends `continue`
after two hours; `/continue` sends it now.
`/btw` forks the current conversation into a new pane or tab, or a Rex floating window.
[`pi-advisor` and `pi-orchestrator`](home/.pi/pi-ybw/profiles/README.md) start Pi
with a stronger advisor model or as a read-only coordinator that delegates to an
executor; plain `pi` never loads them.
[Translate](home/.pi/pi-ybw/extensions/translate/README.md) reviews prompts in the
language you're learning, teaches native-language prompts, and offers `/t` and
`/flashcards`.
[oppi](home/.pi/pi-ybw/extensions/oppi/README.md) rebuilds Pi's four tools from the
Harness Leaderboard findings: default timeouts, background-safe bash, both ends of long
output, and edit results that show the changed lines.
`bootstrap.sh --pi` installs external extensions, not this local package.
For dependency changes, update `home/.pi/pi-ybw/package.json` and its lockfile together.

## Check

```bash
make check-dotfiles
make check-pi
make check  # both
```

## Layout

- [home/](home/): shell, application, Home Manager, and Mise configuration.
- [home/.agents/](home/.agents/): global instructions and workflow skills; `.agents` links here.
- [home/.config/pi/](home/.config/pi/): Pi Roam entry points: `AGENTS.md` links to the shared global policy, `skills/` to domain skills, `prompts/` to the local Pi package prompts.
- [home/.codex/](home/.codex/) and [home/.gemini/config/](home/.gemini/config/): Codex and Antigravity CLI (`agy`) entry points; the Gemini one also holds the `orchestrator` agent that `agy` launches by default. [home/.gemini/GEMINI.md](home/.gemini/GEMINI.md) symlinks to the same shared policy, so Gemini CLI loads identical rules. [home/.gemini/antigravity-cli/settings.json](home/.gemini/antigravity-cli/settings.json) tracks only portable `agy` settings (usage indicators, editor mode, verbosity, thinking, color scheme); machine-local keys such as `trustedWorkspaces` stay untracked and are reset by deployment.
- [home/skills/](home/skills/): domain skills.
- [knowledge/](knowledge/README.md): curated learning links and notes; start with [GPU optimization](knowledge/gpu/README.md).
- [home/.pi/pi-ybw/](home/.pi/pi-ybw/): Pi extensions, skills, prompts, and themes.

Repository rules: [AGENTS.md](AGENTS.md).
