// An agent profile with its built-in defaults filled in, which is what every
// launch line and every question about a space's agent is answered from.

import type {RosterLaunch} from './brigade/roster-profile.ts';
import type {AgentProfileConfig} from './config.ts';
import {
	builtinAgentDefaults,
	isClaudeAgentProfile,
} from './config-launch-flags.ts';

/**
 * An agent profile resolved for a workspace, ready for command assembly.
 * `resumeArgs === undefined` means "no resume attempt — launch directly".
 */
export interface ResolvedAgentProfile {
	name: string;
	/** For a roster launch the harness brigade starts, which is how its CLI is recognised. */
	command: string;
	args: string;
	resumeArgs?: string;
	isClaude: boolean;
	/**
	 * Values to launch with. `''` passes no flag, which keeps the launch
	 * byte-identical for configs that never mention model, effort, or mode.
	 */
	model: string;
	effort: string;
	mode: string;
	/** Flag templates for model/effort/mode; undefined means the CLI gets none. */
	modelArgs?: string;
	effortArgs?: string;
	modeArgs?: string;
	promptArgs?: string;
	/** The deprecated `claude.extra_args`, rendered after model/effort/mode. */
	extraArgs: string[];
	skillPrefix: string;
	/** How the agent takes the companion rules at launch; see agentRulesFlags. */
	rulesArgs: string[];
	env: Record<string, string>;
	/** Set when brigade starts the agent, on the model and effort of its roster. */
	roster?: RosterLaunch;
}

/**
 * Apply the claude-gating predicate and built-in defaults to one agent
 * profile. `resume_args: ''` is an explicit "no resume attempt"; only an
 * absent field gets the built-in default.
 */
export function resolveAgentProfile(
	name: string,
	definition: AgentProfileConfig,
): ResolvedAgentProfile {
	const isClaude = isClaudeAgentProfile(definition);
	const builtin = builtinAgentDefaults(definition);
	const resumeArgs =
		(definition.resume_args ?? builtin.resume_args) || undefined;

	return {
		name,
		command: definition.command,
		args: definition.args ?? '',
		resumeArgs,
		isClaude,
		model: definition.model ?? '',
		effort: definition.effort ?? '',
		mode: definition.mode ?? '',
		modelArgs: definition.model_args ?? builtin.model_args,
		effortArgs: definition.effort_args ?? builtin.effort_args,
		modeArgs: definition.mode_args ?? builtin.mode_args,
		promptArgs: definition.prompt_args ?? builtin.prompt_args,
		extraArgs: [],
		skillPrefix: definition.skill_prefix ?? builtin.skill_prefix ?? '/',
		rulesArgs: builtin.rules_args ?? [],
		env: definition.env ?? {},
	};
}

/** An agent CLI as it comes, with no settings of the user's, under `name`. */
export function bareAgentProfile(
	name: string,
	command: string,
): ResolvedAgentProfile {
	return resolveAgentProfile(name, {command});
}

/**
 * The agent profile every config gets without any `agent_profiles:` section.
 * Defining `agent_profiles.claude` shadows this.
 */
export const BUILTIN_CLAUDE_AGENT_PROFILE: AgentProfileConfig = {
	command: 'claude',
};

/** What a config with no agent profile settings launches. */
export const DEFAULT_RESOLVED_AGENT_PROFILE: ResolvedAgentProfile =
	resolveAgentProfile('claude', BUILTIN_CLAUDE_AGENT_PROFILE);
