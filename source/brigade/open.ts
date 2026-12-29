// `brigade open`, which replaces itself with an agent's harness on the
// account, model and effort asked for. What follows `--` goes to the harness.

import {quoteLaunchValue} from '../config-launch-flags.ts';
import type {ResolvedAgentProfile} from '../resolved-agent-profile.ts';

/** Exits 0 where brigade has the command. */
export const OPEN_PROBE = ['open', '--help'];
/** How brigade ends on a command it doesn't know. */
export const UNKNOWN_COMMAND_EXIT = 2;

type OpenRequest = {
	agent: string;
	/** Null for the agent's default. */
	effort: string | null;
	/** Null leaves the account to brigade. */
	account: string | null;
};

const openCommand = (
	executable: string,
	{agent, effort, account}: OpenRequest,
): string => {
	const flag = (name: string, value: string | null) =>
		value === null ? [] : [name, quoteLaunchValue(value)];
	return [
		quoteLaunchValue(executable),
		'open',
		quoteLaunchValue(agent),
		...flag('--account', account),
		...flag('--effort', effort),
		'--',
	].join(' ');
};

/** What a profile's launch line begins with: its command, or brigade opening the agent. */
export const startCommand = ({
	command,
	roster,
}: Pick<ResolvedAgentProfile, 'command' | 'roster'>): string =>
	roster
		? openCommand(roster.brigade, {
				agent: roster.agent.name,
				effort: roster.effort,
				account: roster.account,
			})
		: command;
