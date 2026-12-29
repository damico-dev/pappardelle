// The agent launch as idow hands it to the scripts that start the sessions,
// resolved by the code the TUI launches with.

import {agentRulesFlags} from './companion-rules.ts';
import {renderAgentLaunchFlags} from './config-launch-flags.ts';
import {startCommand} from './brigade/open.ts';
import {onOtherLogin} from './brigade/roster-profile.ts';
import type {ResolvedAgentProfile} from './resolved-agent-profile.ts';

/** The parts of a launch line, each as it stands in one. */
export type IdowAgentLaunch = {
	agent_profile: string;
	/** What the line begins with. */
	agent_start: string;
	/** The program that runs, which says what it needs around it. */
	agent_command: string;
	agent_is_claude: boolean;
	agent_args: string;
	/** With `{session_id}` unfilled. */
	agent_resume_args: string;
	agent_prompt_args: string;
	agent_skill_prefix: string;
	agent_launch_flags: string;
	agent_env: Record<string, string>;
	/** What this start prints of itself. */
	summary: string[];
	/** Set when brigade starts it: its pane then restores no record of its own. */
	by_brigade: boolean;
	/** Set when it runs on a login whose daemon and files only brigade knows. */
	other_login: boolean;
};

export function idowAgentLaunch(
	profile: ResolvedAgentProfile,
	{rules}: {rules: boolean},
): IdowAgentLaunch {
	const start = startCommand(profile);
	return {
		agent_profile: profile.name,
		agent_start: start,
		agent_command: profile.command,
		agent_is_claude: profile.isClaude,
		agent_args: profile.args,
		agent_resume_args: profile.resumeArgs ?? '',
		agent_prompt_args: profile.promptArgs ?? '',
		agent_skill_prefix: profile.skillPrefix,
		agent_launch_flags: [
			renderAgentLaunchFlags(profile),
			rules ? agentRulesFlags(profile.rulesArgs) : '',
		]
			.join('')
			.trim(),
		agent_env: profile.env,
		summary: [
			...(profile.model ? [`Model: ${profile.model}`] : []),
			...(profile.effort ? [`Effort: ${profile.effort}`] : []),
			...(start === 'claude' ? [] : [`Agent: ${start}`]),
		],
		by_brigade: profile.roster !== undefined,
		other_login: onOtherLogin(profile),
	};
}
