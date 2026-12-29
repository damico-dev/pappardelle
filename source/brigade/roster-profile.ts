// An agent of brigade's roster as an agent profile, on its own or in place of
// one the config defines.

import type {AgentProfileConfig} from '../config.ts';
import {commandName, isCodexCommand} from '../config-launch-flags.ts';
import {
	resolveAgentProfile,
	type ResolvedAgentProfile,
} from '../resolved-agent-profile.ts';
import {isOwnLogin, matchProfile} from './profile-match.ts';
import type {RosterAgent, RosterHarness, RosterRoute} from './roster.ts';

/** The `agent_args:` of the config. */
export type AgentArgs = Partial<Record<RosterHarness, string>>;

/** What the config adds to every agent of the roster. */
export type RosterSettings = {
	env: Record<string, string>;
	args: AgentArgs;
	/** The deprecated `claude.extra_args`. */
	extraArgs: string[];
};

/** An agent profile of the config that a roster agent takes the place of. */
export type TranslatedProfile = {
	definition: AgentProfileConfig;
	/** As it launches without brigade. */
	profile: ResolvedAgentProfile;
	/** The account it runs on; null when nothing says which. */
	account: string | null;
	/** One it names that the agent takes nowhere, so it runs at its default. */
	refusedEffort?: string;
};

/** How brigade starts an agent. */
export type RosterLaunch = {
	/** brigade's executable. */
	brigade: string;
	/** With the routes a launch may take. */
	agent: RosterAgent;
	effort: string | null;
	/** The account it runs on; null until a launch has chosen one. */
	account: string | null;
	settings: RosterSettings;
	from?: TranslatedProfile;
};

/** What is recorded of a launch through brigade, under the name of its agent profile. */
export type RosterRecord = {
	account: string;
	/** The agent profile of the config it took the place of. */
	from: string | null;
	/** Whether that one runs on the same account, so they share a conversation. */
	sharesAccount: boolean;
};

/** The routes that take the launch's effort. */
export const routesFor = ({
	agent,
	effort,
}: Pick<RosterLaunch, 'agent' | 'effort'>): RosterRoute[] =>
	agent.routes.filter(
		route => effort === null || route.efforts.includes(effort),
	);

/** The route a launch runs on, or before one is chosen the first it may. */
export const routeOf = (launch: RosterLaunch): RosterRoute | undefined =>
	launch.account === null
		? routesFor(launch)[0]
		: launch.agent.routes.find(({account}) => account === launch.account);

/** Whether the agent runs on an account brigade signs it in to, with an environment only brigade knows. */
export function onOtherLogin({
	roster,
}: Pick<ResolvedAgentProfile, 'roster'>): boolean {
	if (!roster) return false;
	const route = routeOf(roster);
	return route !== undefined && !isOwnLogin(route);
}

/** An argument as it stands in a command line, quotes and all. */
const WORD = String.raw`(?:[^\s'"]|'[^']*'|"[^"]*")+`;
const MODEL_AND_EFFORT_FLAGS = new RegExp(
	String.raw`(?:^|\s+)(?:--model|--effort|-m)(?:\s+|=)${WORD}`,
	'g',
);
const CODEX_CONFIG_FLAG = new RegExp(
	String.raw`(?:^|\s+)(?:-c|--config)(?:\s+|=)${WORD}`,
	'g',
);

/** A profile's args without the flags brigade passes itself, which codex refuses twice. */
function argsWithoutModel(command: string, args: string): string {
	const rest = args.replaceAll(MODEL_AND_EFFORT_FLAGS, '');
	return (
		isCodexCommand(command)
			? rest.replaceAll(CODEX_CONFIG_FLAG, flag =>
					flag.includes('model_reasoning_effort') ? '' : flag,
				)
			: rest
	).trim();
}

/** The profile a roster agent launches with, on the route its account names. */
export function rosterProfile(
	name: string,
	roster: RosterLaunch,
): ResolvedAgentProfile {
	const {settings, from} = roster;
	// Before a first read nothing says which harness the agent runs on.
	const command = routeOf(roster)?.harness ?? roster.agent.name;
	const {definition} = from ?? {};
	const own = definition
		? argsWithoutModel(definition.command, definition.args ?? '')
		: '';
	const profile = resolveAgentProfile(name, {
		command,
		args: own || settings.args[command as RosterHarness],
		env: from?.profile.env ?? settings.env,
		resume_args: definition?.resume_args,
		mode: definition?.mode,
		mode_args: definition?.mode_args,
		prompt_args: definition?.prompt_args,
		skill_prefix: definition?.skill_prefix,
	});
	return {
		...profile,
		extraArgs: profile.isClaude ? settings.extraArgs : [],
		roster,
	};
}

/** `profile` on another account, which may be on another harness. */
export const onAccount = (
	profile: ResolvedAgentProfile & {roster: RosterLaunch},
	account: string,
): ResolvedAgentProfile & {roster: RosterLaunch} => {
	const roster = {...profile.roster, account};
	return {...rosterProfile(profile.name, roster), roster};
};

/**
 * The roster agent an agent profile stands for, or undefined when it launches
 * as it is: its command does more than start a program, or brigade has no
 * agent for it.
 */
export function translate(
	definition: AgentProfileConfig,
	profile: ResolvedAgentProfile,
	agents: readonly RosterAgent[],
): Pick<RosterLaunch, 'agent' | 'effort' | 'from'> | undefined {
	const command = commandName(definition.command);
	if (command !== definition.command.trim()) return undefined;
	const match = matchProfile(profile, agents);
	const agent =
		match.kind === 'agent' &&
		agents.find(({name}) => name === match.agent.name);
	if (!agent || match.kind !== 'agent') return undefined;
	const onHarness = agent.routes.filter(({harness}) => harness === command);
	// A wrapper named as an agent has none of its own.
	const routes = onHarness.length > 0 ? onHarness : agent.routes;
	const {effort} = match;
	const taken =
		effort === null || routes.some(({efforts}) => efforts.includes(effort));
	return {
		agent: {...agent, routes},
		effort: taken ? effort : null,
		from: {
			definition,
			profile,
			account: match.routes.length === 1 ? match.routes[0]!.account : null,
			...(taken || effort === null ? {} : {refusedEffort: effort}),
		},
	};
}
