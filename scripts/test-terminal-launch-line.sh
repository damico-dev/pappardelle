#!/bin/bash

# Test: the command line the terminal launchers build around the agent launch
# they are handed, already rendered and quoted.
#
# Usage: ./test-terminal-launch-line.sh

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
# shellcheck source=SCRIPTDIR/../test/helpers/shell-asserts.sh
source "$SCRIPT_DIR/../test/helpers/shell-asserts.sh"

# ==========================================================================
section "open-iterm-agent.sh launch flags"
iterm_flags() {
    PAPPARDELLE_TMUX_SOCKET=pappardelle_inner "$SCRIPT_DIR/open-iterm-agent.sh" --worktree /tmp --issue-key STA-1 \
        --repo-name testrepo --agent-session agent-testrepo-STA-1 --companion-session companion-testrepo-STA-1 \
        --no-prompt "$@" --print-launch-flags 2>/dev/null
}
assert_eq "no flags configured → empty" "" "$(iterm_flags)"
assert_eq "launch flags pass through as rendered" " --model 'claude-opus-5[1m]' --effort high" \
    "$(iterm_flags --agent-launch-flags "--model 'claude-opus-5[1m]' --effort high")"
assert_eq "flag order: dsp → args → launch flags" \
    " --dangerously-skip-permissions --verbose --model opus" \
    "$(iterm_flags --skip-permissions --agent-command claude --agent-is-claude true \
        --agent-args --verbose --agent-launch-flags "--model opus")"

# ==========================================================================
# The agent command, flags and resume args are referenced as
# $AGENT_CMD / $AGENT_FLAGS / $AGENT_RESUME inside the double-quoted tmux
# argument and only ever appear literally inside single-quoted assignments,
# so no config value can break the string apart.

section "open-iterm-agent.sh assembled command line"
iterm_command() {
    PAPPARDELLE_TMUX_SOCKET=pappardelle_inner "$SCRIPT_DIR/open-iterm-agent.sh" --worktree /tmp/wt --issue-key QA-1 \
        --repo-name testrepo --agent-session agent-testrepo-QA-1 --companion-session companion-testrepo-QA-1 \
        --no-prompt "$@" --print-command 2>/dev/null | head -1
}

# The line starts with the assignments; a check of its prefix fails with both.
assert_starts_with() {
    if [[ "$3" == "$2"* ]]; then
        pass "$1"
    else
        fail "$1" "Expected to start with: \"$2\"" "Actual:                 \"$3\""
    fi
}

LINE=$(iterm_command)
assert_starts_with "no flags → claude defaults in the assignments" \
    "AGENT_CMD='claude'; AGENT_FLAGS=''; AGENT_RESUME=' --continue';" "$LINE"
assert_contains "flags referenced by expansion, not interpolated" '"$AGENT_CMD$AGENT_FLAGS$AGENT_NAME$AGENT_RESUME' "$LINE"

LINE=$(iterm_command --agent-launch-flags "--model sonnet --effort medium")
assert_starts_with "resolved flags land in the assignment" \
    "AGENT_CMD='claude'; AGENT_FLAGS=' --model sonnet --effort medium';" "$LINE"

# A value full of shell metacharacters, quoted for the inner `sh -c` the
# way the launch flags are rendered, must stay inside the single-quoted
# assignment and never reach the outer shell as syntax. See
# verify-claude-model-effort.ts for the live round-trip that runs this
# exact line and proves nothing is executed.
LINE=$(iterm_command --agent-launch-flags "--model 'ev\"il; echo PWNED > /tmp/pwned.txt'")
HOSTILE_PREFIX="AGENT_CMD='claude'; AGENT_FLAGS=' --model '\\''ev\"il; echo PWNED > /tmp/pwned.txt'\\''';"
assert_starts_with "hostile value stays inside the quoted assignment" "$HOSTILE_PREFIX" "$LINE"

# A non-claude agent gets its own command/args/resume assignments and
# none of the claude flags (--name, dsp).
LINE=$(iterm_command --skip-permissions \
    --agent-command codex --agent-args "--yolo" \
    --agent-resume-args "resume --last" --agent-is-claude false)
assert_starts_with "codex assignments carry command/args/resume" \
    "AGENT_CMD='codex'; AGENT_FLAGS=' --yolo'; AGENT_RESUME=' resume --last';" "$LINE"
case "$LINE" in
    *--name*|*--dangerously-skip-permissions*)
        fail "codex line has no claude flags" "Expected no --name or --dangerously-skip-permissions" "Actual: \"$LINE\"" ;;
    *) pass "codex line has no claude flags" ;;
esac

# Empty resume args → launch-only, no fallback chain (idow
# sends "" for agents without resume_args; omitting the flag entirely
# means claude defaults, i.e. --continue).
LINE=$(iterm_command --agent-command codex --agent-args "--yolo" \
    --agent-resume-args "" --agent-is-claude false)
case "$LINE" in
    *'||'*) fail "codex without resume args has no fallback chain" "Expected no || chain" "Actual: \"$LINE\"" ;;
    *) assert_contains "codex without resume args has no fallback chain" '"$AGENT_CMD$AGENT_FLAGS$AGENT_NAME"' "$LINE" ;;
esac

# ==========================================================================

summarize
