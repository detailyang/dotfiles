#!/usr/bin/env bash

set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

PASSED=0
FAILED=0
PROXY_ENDPOINT="http://127.0.0.1:7890"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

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

# A fake `agy` that prints the arguments it received, so flag injection and
# pass-through are observable without touching the real CLI.
make_fake_agy() {
    local dir="$1"

    mkdir -p "$dir/bin"
    printf '#!/usr/bin/env bash\nprintf "%%s\\n" "$@"\n' > "$dir/bin/agy"
    chmod +x "$dir/bin/agy"
}

test_prompt_run_gets_agent_and_skip_permissions() {
    local dir="$WORK/prompt" out

    make_fake_agy "$dir"
    out="$(PATH="$dir/bin:$PATH" home/bin/agy-orchestrator -p "hello")"
    [[ "$out" == $'--agent\norchestrator\n--dangerously-skip-permissions\n-p\nhello' ]]
}

test_interactive_run_gets_agent_and_skip_permissions() {
    local dir="$WORK/interactive" out

    make_fake_agy "$dir"
    out="$(PATH="$dir/bin:$PATH" home/bin/agy-orchestrator)"
    [[ "$out" == $'--agent\norchestrator\n--dangerously-skip-permissions' ]]
}

test_subcommand_passthrough_reaches_the_binary_unmodified() {
    local dir="$WORK/subcommand" out

    make_fake_agy "$dir"
    out="$(PATH="$dir/bin:$PATH" home/bin/agy-orchestrator plugin list)"
    [[ "$out" == $'plugin\nlist' ]]
}

test_resume_and_explicit_agent_pass_through() {
    local dir="$WORK/resume" out args

    make_fake_agy "$dir"
    for args in "-c" "--continue" "--conversation abc" "--agent reviewer -p x"; do
        out="$(PATH="$dir/bin:$PATH" home/bin/agy-orchestrator $args)"
        [[ "$out" == "$(printf '%s\n' $args)" ]] || return 1
    done
    return 0
}

test_help_passes_through() {
    local dir="$WORK/help" out

    make_fake_agy "$dir"
    out="$(PATH="$dir/bin:$PATH" home/bin/agy-orchestrator --help)"
    [[ "$out" == "--help" ]]
}

test_missing_agy_fails_loudly() {
    local status=0

    PATH="/usr/bin:/bin" home/bin/agy-orchestrator -p x > /dev/null 2>&1 || status=$?
    [[ $status -eq 127 ]]
}

test_proxy_and_compaction_reach_agy() {
    local dir="$WORK/proxy" out

    mkdir -p "$dir/bin"
    printf '%s\n' \
        '#!/usr/bin/env bash' \
        'printf "%s\\n" "${ALL_PROXY:-none}" "${HTTPS_PROXY:-none}" "${HTTP_PROXY:-none}" "${AGY_CLI_AUTO_COMPACT_OVERRIDE:-none}"' \
        > "$dir/bin/agy"
    chmod +x "$dir/bin/agy"
    out="$(PATH="$dir/bin:/usr/bin:/bin" home/bin/agy-orchestrator -p x)"
    [[ "$out" == "$PROXY_ENDPOINT
$PROXY_ENDPOINT
$PROXY_ENDPOINT
70%" ]]
}

check "agy launcher adds the orchestrator agent and skips prompts" test_prompt_run_gets_agent_and_skip_permissions
check "agy launcher exports the proxy endpoint and compaction override" test_proxy_and_compaction_reach_agy
check "agy launcher adds both flags with no arguments" test_interactive_run_gets_agent_and_skip_permissions
check "agy launcher forwards subcommands untouched" test_subcommand_passthrough_reaches_the_binary_unmodified
check "agy launcher forwards resume and explicit agents" test_resume_and_explicit_agent_pass_through
check "agy launcher forwards help" test_help_passes_through
check "agy launcher reports a missing agy" test_missing_agy_fails_loudly

echo ""
echo "Passed: $PASSED"
echo "Failed: $FAILED"

[[ $FAILED -eq 0 ]]
