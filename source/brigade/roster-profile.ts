// An agent of brigade's roster as an agent profile, on its own or in place of
// one the config defines.

import type {AgentProfileConfig} from '../config.ts';
import {commandName, isCodexCommand} from '../config-launch-flags.ts';
import {
	resolveAgentProfile,
	type ResolvedAgentProfile,
} from '../resolved-agent-profile.ts';
import {isOwnLogin, matchProfile, runsOnAccountOf} from './profile-match.ts';
import {parseRosterName} from './roster-name.ts';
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

/** An agent profile that brigade starts. */
export type RosterProfile = ResolvedAgentProfile & {roster: RosterLaunch};

/** What is recorded of a launch through brigade, under the name of its agent profile. */
export type RosterRecord = {
	account: string;
	/** The agent profile of the config it took the place of. */
	from: string | null;
	/** Whether that one runs on the same account, so they share a conversation. */
	sharesAccount: boolean;
};

/** Whether a profile of the config's own can go on with the conversation of a launch through brigade that had its name, or took its place. */
export function sharesConversation(
	profile: ResolvedAgentProfile,
	{account, from, sharesAccount}: RosterRecord,
): boolean {
	if (from === profile.name) return sharesAccount;
	const agent = parseRosterName(profile.name)?.agent;
	return agent !== undefined && runsOnAccountOf(profile, {account, agent});
}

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

/** An argument as it stands in a command line, quotes and all, with the space before it. */
const ARGUMENT = /\s*(?:[^\s'"\\]|\\.|'[^']*'|"(?:[^"\\]|\\.)*")+/gs;
const MODEL_OR_EFFORT = /^(?:--model|--effort|-m)(?:=|$)/;
const CODEX_CONFIG = /^(?:-c|--config)(?:=|$)/;

/** A profile's args without the flags brigade passes itself, which codex refuses twice. */
function argsWithoutModel(harness: string, args: string): string {
	const given = args.match(ARGUMENT) ?? [];
	// One the shell can't read either is its to refuse.
	if (given.join('') !== args.trimEnd()) return args;
	const kept: string[] = [];
	for (let at = 0; at < given.length; at++) {
		const flag = given[at]!.trim();
		const takesNext = !flag.includes('=');
		const value = takesNext ? (given[at + 1] ?? '') : flag;
		const passed =
			MODEL_OR_EFFORT.test(flag) ||
			(isCodexCommand(harness) &&
				CODEX_CONFIG.test(flag) &&
				/model_reasoning_effort\s*=/.test(value));
		if (!passed) kept.push(given[at]!);
		else if (takesNext) at++;
	}

	return kept.join('').trim();
}

/** The profile a roster agent launches with, on the route its account names. */
export function rosterProfile(
	name: string,
	roster: RosterLaunch,
): ResolvedAgentProfile {
	const {settings, from} = roster;
	const harness = routeOf(roster)?.harness;
	const {definition} = from ?? {};
	const own = definition
		? argsWithoutModel(harness ?? definition.command, definition.args ?? '')
		: '';
	const profile = resolveAgentProfile(name, {
		// Before a first read nothing says which harness the agent runs on.
		command: harness ?? roster.agent.name,
		// A YAML block scalar ends in a newline, which would end the launch line.
		args: own || (harness && settings.args[harness]?.trim()),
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
	profile: RosterProfile,
	account: string,
): RosterProfile => {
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
