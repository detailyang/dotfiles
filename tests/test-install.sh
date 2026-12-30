#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

PASSED=0
FAILED=0

check() {
    local name="$1"
    shift

    printf 'Checking %s... ' "$name"
    if "$@"; then
        echo "✓ PASSED"
        PASSED=$((PASSED + 1))
    else
        echo "✗ FAILED"
        FAILED=$((FAILED + 1))
    fi
}

test_installer_has_namespaced_module_boundary() {
    local module
    local result=0

    [[ -x "$PWD/bootstrap.sh" ]] || result=1
    [[ ! -e "$PWD/install.sh" ]] || result=1

    for module in core plan deploy platform packages postinstall main; do
        [[ -f "$PWD/installer/$module.sh" ]] || result=1
    done

    if ! env -i PATH="$PATH" HOME="$HOME" bash --noprofile --norc -c 'source "$1"; declare -F ybw::install::main > /dev/null; ! declare -F | awk "{print \$3}" | grep -qv "^ybw::"' _ "$PWD/bootstrap.sh"; then
        result=1
    fi

    return "$result"
}

test_installer_can_be_sourced() {
    local output

    output="$(bash -c 'cd /; set +o pipefail; source "$1" --help; printf "sourced:%s:pipefail=%s" "$PWD" "$(set -o | awk '\''$1 == "pipefail" {print $2}'\'')"' _ "$PWD/bootstrap.sh")"
    [[ "$output" == "sourced:/:pipefail=off" ]]
}

test_deploy_is_scoped_and_backed_up() {
    local backup_dir
    local candidate
    local home_dir
    local status=0
    local untracked_path="$PWD/home/install-test-untracked-$$"
    local untracked_nested_path="$PWD/home/.config/install-test-untracked-$$"

    home_dir="$(mktemp -d)"
    trap 'rm -f "$untracked_path" "$untracked_nested_path"; rm -rf "$home_dir"' RETURN
    mkdir -p "$home_dir/.config/fish" "$home_dir/.codex"
    printf 'old fish config\n' > "$home_dir/.config/fish/config.fish"
    printf 'old codex rules\n' > "$home_dir/.codex/AGENTS.md"
    printf 'must not deploy\n' > "$untracked_path"
    printf 'must not deploy\n' > "$untracked_nested_path"

    (
        HOME="$home_dir"
        export HOME
        source "$PWD/bootstrap.sh"
        ybw::deploy::run true > /dev/null || exit 1
        [[ "$(< "$home_dir/.codex/AGENTS.md")" == "old codex rules" ]] || exit 1
        [[ ! -e "$home_dir/.agents/AGENTS.md" ]] || exit 1
        ybw::deploy::run false > /dev/null || exit 1
        ybw::deploy::run false > /dev/null
    ) || status=1

    backup_dir=""
    for candidate in "$home_dir"/.dotfiles-backup-*; do
        if [[ -f "$candidate/.config/fish/config.fish" ]]; then
            backup_dir="$candidate"
            break
        fi
    done
    [[ ! -e "$home_dir/$(basename "$untracked_path")" ]] || status=1
    [[ ! -e "$home_dir/.config/$(basename "$untracked_nested_path")" ]] || status=1
    [[ ! -e "$home_dir/.codex/.env" ]] || status=1
    [[ ! -e "$home_dir/greptimedb_data" ]] || status=1
    [[ ! -e "$home_dir/scripts" ]] || status=1
    [[ -d "$home_dir/.pi/pi-ybw" && ! -L "$home_dir/.pi/pi-ybw" ]] || status=1
    [[ ! -e "$home_dir/home" ]] || status=1
    [[ -f "$home_dir/.bashrc" ]] || status=1
    [[ -f "$home_dir/.config/fish/config.fish" ]] || status=1
    [[ -f "$home_dir/.agents/AGENTS.md" ]] || status=1
    cmp "$PWD/home/.codex/AGENTS.md" "$home_dir/.codex/AGENTS.md" || status=1
    cmp "$PWD/home/.agents/AGENTS.md" "$home_dir/.codex/../.agents/AGENTS.md" || status=1
    [[ -s "$home_dir/.codex/../.agents/references/reasoning.md" ]] || status=1
    [[ -L "$home_dir/.config/opencode/AGENTS.md" ]] || status=1
    [[ "$(readlink "$home_dir/.config/opencode/AGENTS.md")" == "../../.agents/AGENTS.md" ]] || status=1
    [[ -L "$home_dir/.gemini/config/AGENTS.md" ]] || status=1
    [[ "$(readlink "$home_dir/.gemini/config/AGENTS.md")" == "../../.agents/AGENTS.md" ]] || status=1
    cmp "$PWD/home/.agents/AGENTS.md" "$home_dir/.gemini/config/AGENTS.md" || status=1
    [[ -L "$home_dir/.gemini/GEMINI.md" ]] || status=1
    [[ "$(readlink "$home_dir/.gemini/GEMINI.md")" == "../.agents/AGENTS.md" ]] || status=1
    cmp "$PWD/home/.agents/AGENTS.md" "$home_dir/.gemini/GEMINI.md" || status=1
    [[ -L "$home_dir/.config/pi/AGENTS.md" ]] || status=1
    [[ "$(readlink "$home_dir/.config/pi/AGENTS.md")" == "../../.agents/AGENTS.md" ]] || status=1
    cmp "$PWD/home/.agents/AGENTS.md" "$home_dir/.config/pi/AGENTS.md" || status=1
    [[ -L "$home_dir/.config/pi/skills" ]] || status=1
    [[ "$(readlink "$home_dir/.config/pi/skills")" == "../../skills" ]] || status=1
    [[ -f "$home_dir/.config/pi/skills/complexity-optimizer/SKILL.md" ]] || status=1
    [[ -L "$home_dir/.config/pi/prompts" ]] || status=1
    [[ "$(readlink "$home_dir/.config/pi/prompts")" == "../../.pi/pi-ybw/prompts" ]] || status=1
    [[ -f "$home_dir/.config/pi/prompts/handoff.md" ]] || status=1
    [[ -f "$home_dir/.gemini/config/agents/orchestrator/agent.md" ]] || status=1
    cmp "$PWD/home/.gemini/config/agents/orchestrator/agent.md" "$home_dir/.gemini/config/agents/orchestrator/agent.md" || status=1
    cmp "$PWD/home/.gemini/antigravity-cli/settings.json" "$home_dir/.gemini/antigravity-cli/settings.json" || status=1
    [[ -x "$home_dir/bin/agy-orchestrator" ]] || status=1
    grep -Fq 'agy-orchestrator' "$home_dir/fish/agy.fish" || status=1
    grep -Fq 'agy-orchestrator' "$home_dir/bash/.aliases" || status=1
    if [[ -n "$backup_dir" ]]; then
        [[ -f "$backup_dir/.config/fish/config.fish" ]] || status=1
        [[ "$(< "$backup_dir/.config/fish/config.fish")" == "old fish config" ]] || status=1
        [[ -f "$backup_dir/.codex/AGENTS.md" ]] && [[ "$(< "$backup_dir/.codex/AGENTS.md")" == "old codex rules" ]] || status=1
        rsync -a "$backup_dir/" "$home_dir/" > /dev/null || status=1
        [[ "$(< "$home_dir/.config/fish/config.fish")" == "old fish config" ]] || status=1
        [[ "$(< "$home_dir/.codex/AGENTS.md")" == "old codex rules" ]] || status=1
    else
        status=1
    fi

    rm -f "$untracked_path" "$untracked_nested_path"
    rm -rf "$home_dir"
    trap - RETURN
    return "$status"
}

test_deploy_syncs_local_pi_package() {
    local untracked_pi_path="$PWD/home/.pi/pi-ybw/install-test-untracked-$$"
    local home_dir
    local result=0
    local source_file
    local target_file
    local stale_file
    local dependency_file
    local symlink_target

    home_dir="$(mktemp -d)"
    symlink_target="$(mktemp -d)"
    trap 'rm -f "$untracked_pi_path"; rm -rf "$home_dir" "$symlink_target"' RETURN
    source_file="$PWD/home/.pi/pi-ybw/CONTEXT.md"
    target_file="$home_dir/.pi/pi-ybw/CONTEXT.md"
    stale_file="$home_dir/.pi/pi-ybw/extensions/stale-extension/index.ts"
    dependency_file="$home_dir/.pi/pi-ybw/node_modules/example-package/index.js"
    printf 'untracked pi file\n' > "$untracked_pi_path"
    mkdir -p "$home_dir/.pi"
    ln -s "$symlink_target" "$home_dir/.pi/pi-ybw"
    (
        HOME="$home_dir"
        export HOME
        source "$PWD/bootstrap.sh"
        ybw::deploy::run true > /dev/null || exit 1
        [[ -L "$home_dir/.pi/pi-ybw" ]] || exit 1
        rm -f "$home_dir/.pi/pi-ybw"
        mkdir -p "$(dirname "$stale_file")" "$(dirname "$dependency_file")"
        printf 'stale extension\n' > "$stale_file"
        printf 'installed dependency\n' > "$dependency_file"
        ybw::deploy::run false > /dev/null || exit 1
        [[ -d "$home_dir/.pi/pi-ybw" && ! -L "$home_dir/.pi/pi-ybw" ]] || exit 1
        cmp "$source_file" "$target_file" || exit 1
        [[ ! -e "$stale_file" ]] || exit 1
        [[ ! -e "$home_dir/.pi/pi-ybw/$(basename "$untracked_pi_path")" ]] || exit 1
        [[ ! -e "$home_dir/.pi/pi-ybw/node_modules/typescript" ]] || exit 1
        [[ -f "$dependency_file" ]] || exit 1
        [[ ! -e "$home_dir/pi" ]] || exit 1
        # The snapshot taken before the sync keeps removed files recoverable
        # without copying installed dependencies.
        backup_pi=( "$home_dir"/.dotfiles-backup-*/.pi/pi-ybw )
        [[ ${#backup_pi[@]} -eq 1 && -d "${backup_pi[0]}" ]] || exit 1
        [[ -f "${backup_pi[0]}/extensions/stale-extension/index.ts" ]] || exit 1
        [[ ! -e "${backup_pi[0]}/node_modules" ]] || exit 1
        ybw::deploy::run false > /dev/null || exit 1
        cmp "$source_file" "$target_file" || exit 1
        [[ -f "$dependency_file" ]] || exit 1
        printf 'preserve symlink target\n' > "$symlink_target/sentinel"
        rm -rf "$home_dir/.pi/pi-ybw"
        ln -s "$symlink_target" "$home_dir/.pi/pi-ybw"
        ybw::deploy::run false > /dev/null || exit 1
        [[ -d "$home_dir/.pi/pi-ybw" && ! -L "$home_dir/.pi/pi-ybw" ]] || exit 1
        [[ -f "$symlink_target/sentinel" && ! -e "$symlink_target/CONTEXT.md" ]] || exit 1
        cmp "$source_file" "$target_file" || exit 1
    ) || result=1
    rm -f "$untracked_pi_path"
    rm -rf "$home_dir" "$symlink_target"
    trap - RETURN

    return "$result"
}

test_linux_rejects_mac_apps_before_deploy() {
    local fake_bin
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    printf '#!/bin/sh\nif [ "${1:-}" = "-m" ]; then echo x86_64; else echo Linux; fi\n' > "$fake_bin/uname"
    chmod +x "$fake_bin/uname"

    output="$(PATH="$fake_bin:$PATH" "$PWD/bootstrap.sh" --no-pull --dry-run --mac-apps 2>&1)" || status=$?
    rm -rf "$fake_bin"

    [[ $status -ne 0 ]] || result=1
    [[ "$output" == *"--mac-apps is supported on macOS only"* ]] || result=1
    [[ "$output" != *"Deploying Configuration Files"* ]] || result=1
    return "$result"
}

test_profile_requires_home_manager() {
    local output
    local result=0
    local status=0

    output="$("$PWD/bootstrap.sh" --no-pull --dry-run --profile desktop 2>&1)" || status=$?

    [[ $status -ne 0 ]] || result=1
    [[ "$output" == *"--profile requires --home-manager"* ]] || result=1
    [[ "$output" != *"Deploying Configuration Files"* ]] || result=1
    return "$result"
}

test_missing_rsync_fails_during_plan_validation() {
    local fake_bin
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    ln -s /bin/bash "$fake_bin/bash"
    ln -s /usr/bin/dirname "$fake_bin/dirname"
    ln -s "$(command -v git)" "$fake_bin/git"
    printf '#!/bin/sh\necho Darwin\n' > "$fake_bin/uname"
    chmod +x "$fake_bin/uname"

    output="$(PATH="$fake_bin" "$PWD/bootstrap.sh" --no-pull --dry-run 2>&1)" || status=$?
    rm -rf "$fake_bin"

    [[ $status -ne 0 ]] || result=1
    [[ "$output" == *"rsync is not installed"* ]] || result=1
    [[ "$output" != *"Deploying Configuration Files"* ]] || result=1
    return "$result"
}

test_macos_standard_plan_does_not_require_homebrew() {
    local fake_bin
    local home_dir
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    home_dir="$(mktemp -d)"
    mkdir -p "$home_dir/.local/share/omf"
    ln -s /bin/bash "$fake_bin/bash"
    ln -s /usr/bin/dirname "$fake_bin/dirname"
    ln -s "$(command -v git)" "$fake_bin/git"
    ln -s "$(command -v rsync)" "$fake_bin/rsync"
    ln -s "$(command -v sudo)" "$fake_bin/sudo"
    printf '#!/bin/sh\necho Darwin\n' > "$fake_bin/uname"
    chmod +x "$fake_bin/uname"

    output="$(HOME="$home_dir" PATH="$fake_bin" bash -c 'source "$1"; ybw::plan::reset; ybw::plan::parse; ybw::plan::validate' _ "$PWD/bootstrap.sh" 2>&1)" || status=$?
    rm -rf "$fake_bin" "$home_dir"

    [[ $status -eq 0 ]] || result=1
    [[ "$output" != *"brew is not installed"* ]] || result=1
    return "$result"
}

test_macos_prefers_home_manager_fish() {
    local fake_bin
    local fish_path
    local home_dir
    local output

    fake_bin="$(mktemp -d)"
    home_dir="$(mktemp -d)"
    fish_path="$home_dir/.local/state/nix/profiles/home-manager/home-path/bin/fish"
    mkdir -p "$(dirname "$fish_path")"
    printf '#!/bin/sh\nexit 0\n' > "$fish_path"
    printf '#!/bin/sh\nexit 0\n' > "$fake_bin/fish"
    chmod +x "$fish_path" "$fake_bin/fish"

    output="$(HOME="$home_dir" PATH="$fake_bin:$PATH" bash -c 'source "$1"; ybw::macos::find_fish' _ "$PWD/bootstrap.sh")"
    rm -rf "$fake_bin" "$home_dir"

    [[ "$output" == "$fish_path" ]]
}

test_linux_timezone_uses_timedatectl() {
    local fake_bin
    local output
    local result=0
    local timezone_args

    fake_bin="$(mktemp -d)"
    timezone_args="$fake_bin/timedatectl.args"
    printf '#!/bin/sh\nprintf "%%s\\n" "$*" > "%s"\n' "$timezone_args" > "$fake_bin/timedatectl"
    printf '#!/bin/sh\nprintf "/usr/share/zoneinfo/UTC\\n"\n' > "$fake_bin/readlink"
    chmod +x "$fake_bin/timedatectl" "$fake_bin/readlink"

    output="$(PATH="$fake_bin:$PATH" bash -c '
        source "$1"
        ybw::command::as_root() { "$@"; }
        ybw::linux::configure_timezone
    ' _ "$PWD/bootstrap.sh" 2>&1)" || result=1
    [[ "$output" == *"Timezone set to Asia/Taipei"* ]] || result=1
    [[ "$(< "$timezone_args")" == "set-timezone Asia/Taipei" ]] || result=1

    rm -rf "$fake_bin"
    return "$result"
}

test_linux_timezone_falls_back_without_systemd() {
    local fake_bin
    local output
    local result=0
    local timezone_args

    fake_bin="$(mktemp -d)"
    timezone_args="$fake_bin/ln.args"
    printf '#!/bin/sh\nexit 1\n' > "$fake_bin/timedatectl"
    printf '#!/bin/sh\nprintf "/usr/share/zoneinfo/UTC\\n"\n' > "$fake_bin/readlink"
    printf '#!/bin/sh\nprintf "%%s\\n" "$*" > "%s"\n' "$timezone_args" > "$fake_bin/ln"
    chmod +x "$fake_bin/timedatectl" "$fake_bin/readlink" "$fake_bin/ln"

    output="$(PATH="$fake_bin:$PATH" bash -c '
        source "$1"
        ybw::command::as_root() { "$@"; }
        ybw::linux::configure_timezone
    ' _ "$PWD/bootstrap.sh" 2>&1)" || result=1
    [[ "$output" == *"Falling back to linking /etc/localtime directly"* ]] || result=1
    [[ "$(< "$timezone_args")" == "-sfn /usr/share/zoneinfo/Asia/Taipei /etc/localtime" ]] || result=1

    rm -rf "$fake_bin"
    return "$result"
}

test_requested_npx_failure_is_reported() {
    local fake_bin
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    printf '#!/bin/sh\ncase "$*" in\n  *"skills list -g"*|*"ctx7 setup"*) exit 0 ;;\n  *) exit 7 ;;\nesac\n' > "$fake_bin/mise"
    chmod +x "$fake_bin/mise"

    output="$(PATH="$fake_bin:$PATH" bash -c 'source "$1"; ybw::packages::install_npx' _ "$PWD/bootstrap.sh" 2>&1)" || status=$?
    rm -rf "$fake_bin"

    [[ $status -ne 0 ]] || result=1
    [[ "$output" == *"npx tools installation failed"* ]] || result=1
    [[ "$output" != *"npx tools installation completed"* ]] || result=1
    return "$result"
}

test_requested_pi_failure_is_reported() {
    local fake_bin
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    printf '#!/bin/sh\nexit 9\n' > "$fake_bin/pi"
    chmod +x "$fake_bin/pi"

    output="$(PATH="$fake_bin:$PATH" bash -c 'source "$1"; ybw::packages::install_pi_extensions' _ "$PWD/bootstrap.sh" 2>&1)" || status=$?
    rm -rf "$fake_bin"

    [[ $status -ne 0 ]] || result=1
    [[ "$output" == *"PI extensions installation failed"* ]] || result=1
    [[ "$output" != *"PI extensions installation completed"* ]] || result=1
    return "$result"
}

test_optional_postinstall_failure_is_counted() {
    local fake_bin
    local home_dir
    local output
    local result=0

    fake_bin="$(mktemp -d)"
    home_dir="$(mktemp -d)"
    printf '#!/bin/sh\necho Linux\n' > "$fake_bin/uname"
    printf '#!/bin/sh\nexit 11\n' > "$fake_bin/fish"
    printf '#!/bin/sh\nexit 12\n' > "$fake_bin/curl"
    chmod +x "$fake_bin/uname" "$fake_bin/fish" "$fake_bin/curl"

    output="$(HOME="$home_dir" PATH="$fake_bin:$PATH" bash -c 'source "$1"; ybw::postinstall::run; printf "\nstatus:%s warnings:%s" "$?" "${YBW_INSTALL_WARNING_COUNT:-missing}"' _ "$PWD/bootstrap.sh" 2>&1)"
    rm -rf "$fake_bin" "$home_dir"

    [[ "$output" == *"status:0 warnings:1"* ]] || result=1
    [[ "$output" == *"Post-install configuration completed with 1 warning"* ]] || result=1
    return "$result"
}

test_home_mirror_defines_the_deployment_file_list() {
    local file_list
    local result=0

    file_list="$(mktemp)"
    bash -c 'source "$1"; ybw::deploy::list_tree_files home home "$2"' _ "$PWD/bootstrap.sh" "$file_list" > /dev/null || result=1
    [[ -s "$file_list" ]] || result=1
    grep -qx '.bashrc' "$file_list" || result=1
    ! grep -q '^home/' "$file_list" || result=1
    rm -f "$file_list"

    return "$result"
}

test_agent_skills_live_in_the_home_mirror() {
    local file_list
    local result=0
    local status=0

    [[ -L "$PWD/.agents" ]] || result=1
    [[ "$(readlink "$PWD/.agents")" == "home/.agents" ]] || result=1
    [[ -f "$PWD/.agents/skills/herdr/SKILL.md" ]] || result=1

    file_list="$(mktemp)"
    bash -c 'source "$1"; ybw::deploy::list_tree_files home home "$2"' _ "$PWD/bootstrap.sh" "$file_list" > /dev/null || result=1
    grep -qx '.agents/AGENTS.md' "$file_list" || result=1

    bash -c 'source "$1"; ybw::deploy::list_tree_files missing-install-root "" "$2"' _ "$PWD/bootstrap.sh" "$file_list" > /dev/null 2>&1 || status=$?
    [[ $status -ne 0 ]] || result=1
    rm -f "$file_list"

    return "$result"
}

test_remote_bootstrap_download_failures_are_reported() {
    local fake_bin
    local home_dir
    local output
    local result=0
    local status=0

    fake_bin="$(mktemp -d)"
    home_dir="$(mktemp -d)"
    printf '#!/bin/sh\nexit 12\n' > "$fake_bin/curl"
    printf '#!/bin/sh\nexit 0\n' > "$fake_bin/fish"
    chmod +x "$fake_bin/curl" "$fake_bin/fish"

    output="$(HOME="$home_dir" PATH="$fake_bin:$PATH" bash -c 'source "$1"; set +o pipefail; ybw::remote::run_installer fixture https://example.invalid/install.sh sh' _ "$PWD/bootstrap.sh" 2>&1)" || status=$?
    [[ $status -eq 1 && "$output" == *"Failed to download fixture"* ]] || result=1

    status=0
    output="$(HOME="$home_dir" PATH="$fake_bin:$PATH" bash -c 'source "$1"; set +o pipefail; ybw::postinstall::setup_oh_my_fish' _ "$PWD/bootstrap.sh" 2>&1)" || status=$?
    [[ $status -eq 1 && "$output" == *"Failed to download oh-my-fish"* ]] || result=1

    rm -rf "$fake_bin" "$home_dir"
    return "$result"
}

test_macos_postinstall_uses_only_configured_integrations() {
    local home_dir
    local output
    local result=0

    home_dir="$(mktemp -d)"
    output="$(HOME="$home_dir" bash -c '
        source "$1"
        ybw::platform::is_macos() { return 0; }
        ybw::remote::run_installer() { echo "unexpected remote installer"; return 1; }
        ybw::postinstall::setup_oh_my_fish() { echo "fish-ready"; }
        ybw::postinstall::setup_lazygit_symlink() { echo "lazygit-ready"; }
        ybw::postinstall::run
        printf "warnings:%s" "$YBW_INSTALL_WARNING_COUNT"
    ' _ "$PWD/bootstrap.sh" 2>&1)" || result=1
    rm -rf "$home_dir"

    [[ "$output" == *"fish-ready"* && "$output" == *"lazygit-ready"* ]] || result=1
    [[ "$output" == *"warnings:0"* && "$output" != *"unexpected remote installer"* ]] || result=1
    return "$result"
}

test_home_manager_activation_exposes_profile_binaries() {
    local fake_bin
    local home_dir
    local hm_bin
    local output
    local result=0

    fake_bin="$(mktemp -d)"
    home_dir="$(mktemp -d)"
    hm_bin="$home_dir/.local/state/nix/profiles/home-manager/home-path/bin"
    mkdir -p "$home_dir/.config/home-manager" "$hm_bin"
    touch "$home_dir/.config/home-manager/flake.nix" "$home_dir/.config/home-manager/flake.lock"
    printf '#!/bin/sh\nexit 0\n' > "$fake_bin/nix"
    printf '#!/bin/sh\nprintf "hm-mise"\n' > "$hm_bin/mise"
    chmod +x "$fake_bin/nix" "$hm_bin/mise"

    output="$(HOME="$home_dir" USER="" PATH="$fake_bin:/usr/bin:/bin" bash -c '
        source "$1"
        ybw::packages::activate_home_manager development > /dev/null
        printf "%s:%s" "$(command -v mise)" "$USER"
    ' _ "$PWD/bootstrap.sh" 2>&1)" || result=1
    rm -rf "$fake_bin" "$home_dir"

    [[ "$output" == "$hm_bin/mise:$(id -un)" ]] || result=1
    return "$result"
}

check "installer exposes a namespaced module boundary" test_installer_has_namespaced_module_boundary
check "installer can be sourced without execution or cwd changes" test_installer_can_be_sourced
check "deployment is scoped to tracked files and preserves replaced paths" test_deploy_is_scoped_and_backed_up
check "deployment syncs the local Pi package with rsync" test_deploy_syncs_local_pi_package
check "the home mirror defines the deployment file list" test_home_mirror_defines_the_deployment_file_list
check "agent skills live in the home mirror" test_agent_skills_live_in_the_home_mirror
check "Linux rejects macOS app selection before deployment" test_linux_rejects_mac_apps_before_deploy
check "Home Manager profile selection is not a silent no-op" test_profile_requires_home_manager
check "missing rsync fails during plan validation" test_missing_rsync_fails_during_plan_validation
check "standard macOS plans do not require Homebrew" test_macos_standard_plan_does_not_require_homebrew
check "macOS prefers Home Manager Fish over PATH fallbacks" test_macos_prefers_home_manager_fish
check "Linux timezone configuration uses timedatectl" test_linux_timezone_uses_timedatectl
check "Linux timezone configuration falls back without systemd" test_linux_timezone_falls_back_without_systemd
check "requested npx failures produce a failed result" test_requested_npx_failure_is_reported

check "requested PI failures produce a failed result" test_requested_pi_failure_is_reported
check "optional post-install failures are counted" test_optional_postinstall_failure_is_counted
check "macOS post-install runs only configured integrations" test_macos_postinstall_uses_only_configured_integrations
check "Home Manager activation exposes profile binaries on PATH" test_home_manager_activation_exposes_profile_binaries
check "remote bootstrap download failures are reported" test_remote_bootstrap_download_failures_are_reported

echo ""
echo "Passed: $PASSED"
echo "Failed: $FAILED"

[[ $FAILED -eq 0 ]]
