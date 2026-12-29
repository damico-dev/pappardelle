#!/bin/bash

# resolve-agent-config.sh - Resolve the settings idow reads around the agent it launches, with layered override support
#
# Usage: resolve-agent-config.sh --config <path> [--local-config <path>] [--home-config <path>] [--merged <path>] [--profile <name>]
#
# What the agent itself launches on is the binary's to say (agent-launch in
# source/state-cli.ts), so idow and the TUI can't drift.
#
# Layers (lowest → highest priority):
#   1. Home config    (~/.pappardelle/.pappardelle.yml) — personal defaults across all repos
#   2. Project config (.pappardelle.yml)                — repo-level settings
#   3. Local config   (.pappardelle.local.yml)          — personal overrides (gitignored)
#
# init_cmd and skip_permissions stay top-level-only here even when --profile is
# given. The selected profile's initialization_command comes back on its own as
# profile_init_cmd, with profile_init_cmd_set saying whether the profile sets
# the key at all: an explicit '' clears the top-level command, which idow
# applies. The deprecated claude.initialization_command is
# renamed to initialization_command in each layer before the merge (see
# merge_config_layers), so a more specific layer wins whichever spelling it
# uses.
#
# --merged <path> is the three layers already merged by merge_config_layers,
# which idow does once per run; values resolve from it instead of merging
# again. The raw layers are still read for the warnings, which name the file
# to edit.
#
# deprecation_warnings and profile_deprecation_warnings hold one line per
# deprecated claude.* key a raw layer still sets, top-level and for --profile,
# each naming the file. idow prints them.
#
# companion_command is resolved here too, profile-first over the merged layers,
# so a top-level value in the home config reaches every repo. The built-in
# default applies only when no layer defines the key at any level; an explicit
# "" (plain shell) is preserved. Mirrors getCompanionCommand() in source/config.ts.
#
# Output: JSON object with resolved values:
#   {"init_cmd": "...", "profile_init_cmd_set": "true|false", "profile_init_cmd": "...",
#    "skip_permissions": "true|false", "companion_command": "...",
#    "workspace_aware": "true|false", "deprecation_warnings": "...",
#    "profile_deprecation_warnings": "..."}

set -eo pipefail

CONFIG_PATH=""
LOCAL_CONFIG_PATH=""
HOME_CONFIG_PATH=""
MERGED_CONFIG_PATH=""
PROFILE=""

while [[ $# -gt 0 ]]; do
    case $1 in
        --config)
            CONFIG_PATH="$2"
            shift 2
            ;;
        --local-config)
            LOCAL_CONFIG_PATH="$2"
            shift 2
            ;;
        --home-config)
            HOME_CONFIG_PATH="$2"
            shift 2
            ;;
        --merged)
            MERGED_CONFIG_PATH="$2"
            shift 2
            ;;
        --profile)
            PROFILE="$2"
            shift 2
            ;;
        *)
            echo "Error: Unknown option: $1" >&2
            exit 1
            ;;
    esac
done

if [[ -z "$CONFIG_PATH" ]]; then
    echo "Error: --config is required" >&2
    exit 1
fi

# shellcheck source=SCRIPTDIR/provider-helpers.sh
source "$(dirname "${BASH_SOURCE[0]}")/provider-helpers.sh"

LAYERS=()
for layer in "$HOME_CONFIG_PATH" "$CONFIG_PATH" "$LOCAL_CONFIG_PATH"; do
    [[ -n "$layer" && -f "$layer" ]] && LAYERS+=("$layer")
done
if (( ${#LAYERS[@]} == 0 )); then
    echo "Error: No config file found: $CONFIG_PATH" >&2
    exit 1
fi

if [[ -n "$MERGED_CONFIG_PATH" ]]; then
    RESOLVED=$(<"$MERGED_CONFIG_PATH")
else
    RESOLVED=$(merge_config_layers "$HOME_CONFIG_PATH" "$CONFIG_PATH" "$LOCAL_CONFIG_PATH")
fi

# Resolve all fields from one parse; startup calls this for the selected profile.
# Select only the keys read below before the JSON step: yq cannot write values
# such as .inf or a 20-digit integer as JSON, and such a value in an unrelated
# key must not stop idow (which runs with set -e).
# shellcheck disable=SC2016 # $selected and strenv() are yq, not shell
RESOLVED_JSON=$(printf '%s\n' "$RESOLVED" | PROFILE="$PROFILE" yq -o=json '
    (.profiles[strenv(PROFILE)] // {}) as $selected |
    {
        "workspace_aware_agents": .workspace_aware_agents,
        "initialization_command": .initialization_command,
        "skip_permissions": .claude.dangerously_skip_permissions,
        "companion_command": .companion_command,
        "selected": {"companion_command": $selected.companion_command},
        "profile_init": ($selected | pick(["initialization_command"]))
    }
' | jq '
    {
        init_cmd: (.initialization_command // ""),
        profile_init_cmd_set: (.profile_init | has("initialization_command")),
        profile_init_cmd: (.profile_init.initialization_command // ""),
        skip_permissions: (.skip_permissions == true),
        companion_command: (.selected.companion_command // .companion_command // "GIT_OPTIONAL_LOCKS=0 gitui" | sub("\n+$"; "")),
        workspace_aware: (.workspace_aware_agents == true)
    } |
    with_entries(.value |= tostring)
')

# merge_config_layers already moved claude.initialization_command per layer,
# so the warnings read the raw layers to name the file to edit: the
# top-level ones, and the selected profile's. `eval` (not eval-all) keeps
# filename per file.
LAYER_SPEC_MERGE=()
for layer in "${LAYERS[@]}"; do
    has_yaml_merge_keys "$(<"$layer")" && LAYER_SPEC_MERGE=(--yaml-fix-merge-anchor-to-spec)
done
# shellcheck disable=SC2016 # yq and jq expressions, not shell
LAYER_CHECKS=$(PROFILE="$PROFILE" yq eval "${LAYER_SPEC_MERGE[@]}" -o=json -I=0 '
    explode(.) |
    ["model", "effort", "extra_args"] as $launch_keys |
    (.profiles[strenv(PROFILE)].claude // {}) as $profile_claude |
    {
        "file": filename,
        "init": (.claude.initialization_command != null),
        "keys": ((.claude // {}) | pick($launch_keys) | keys),
        "profile_init": ($profile_claude.initialization_command != null),
        "profile_keys": ($profile_claude | pick($launch_keys) | keys)
    }
' "${LAYERS[@]}")
DEPRECATIONS=$(jq -s --arg profile "$PROFILE" '
    def target: if . == "extra_args" then "args" else . end;
    {
        deprecation_warnings: [.[] | .file as $f |
            (select(.init) | "\($f): claude.initialization_command is deprecated — rename it to the top-level initialization_command"),
            (.keys | sort[] | "\($f): claude.\(.) is deprecated — set \(target) on an agent profile (agent_profiles.<name>.\(target)) and select it with agent_profile")
        ] | join("\n"),
        profile_deprecation_warnings: (if $profile == "" then "" else [.[] | .file as $f |
            (select(.profile_init) | "\($f): profiles.\($profile).claude.initialization_command is deprecated — rename it to profiles.\($profile).initialization_command"),
            (.profile_keys | sort[] | "\($f): profiles.\($profile).claude.\(.) is deprecated — set \(target) on an agent profile (agent_profiles.<name>.\(target)) and select it with profiles.\($profile).agent_profile")
        ] | join("\n") end)
    }
' <<< "$LAYER_CHECKS")

jq --argjson deprecations "$DEPRECATIONS" '. + $deprecations' <<< "$RESOLVED_JSON"
