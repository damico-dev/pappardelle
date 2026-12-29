// Which agent of brigade's roster an agent profile of the config stands for,
// by its command and model, and the room a space on it has.

import {
	agentProfileNames,
	getNamedAgentProfile,
	type PappardelleConfig,
	type ResolvedAgentProfile,
} from '../config.ts';
import {
	AGY_EFFORT_SUFFIX_PATTERN,
	commandName,
	isClaudeCommand,
	renderAgentLaunchFlags,
	unwrapCommand,
} from '../config-launch-flags.ts';
import type {
	BrigadeAgent,
	BrigadeOutcome,
	BrigadeRoute,
	CapacityReading,
	Quota,
} from './port.ts';
import {roomOf, type Room} from './room.ts';

export type ProfileMatch =
	| {
			kind: 'agent';
			agent: BrigadeAgent;
			/** Null when the profile names none. */
			effort: string | null;
			/** The one it runs on, or each it may when nothing says which. */
			routes: BrigadeRoute[];
	  }
	/** It names no model, so it may be any agent on its account. */
	| {kind: 'any-agent'; routes: BrigadeRoute[]}
	| {kind: 'none'; why: 'no-match' | 'no-agent' | 'other-account'};

export type ProfileRoom = {
	profile: string;
	/** The agent of the roster it stands for, and the effort it names. */
	agent: string | null;
	effort: string | null;
	account: string | null;
	room: Room;
	/** The usage windows that cover what it runs. */
	quotas: Quota[];
	quotasReadAt: number | null;
};

export const profileRooms = (
	config: PappardelleConfig,
	outcome: BrigadeOutcome<CapacityReading>,
): ProfileRoom[] =>
	agentProfileNames(config).map(name => ({
		profile: name,
		...profileRoom(getNamedAgentProfile(config, name), outcome),
	}));

export const profileRoom = (
	profile: ResolvedAgentProfile,
	outcome: BrigadeOutcome<CapacityReading>,
): Omit<ProfileRoom, 'profile'> => ({
	agent: null,
	effort: null,
	account: null,
	quotas: [],
	quotasReadAt: null,
	...(outcome.kind === 'read'
		? roomOfMatch(matchProfile(profile, outcome.reading.agents))
		: {room: {kind: 'unknown', why: outcome.kind}}),
});

function roomOfMatch(
	match: ProfileMatch,
): Partial<ProfileRoom> & Pick<ProfileRoom, 'room'> {
	switch (match.kind) {
		case 'none': {
			return {room: {kind: 'unknown', why: match.why}};
		}

		case 'any-agent': {
			const [{account, quotas, quotasReadAt}, ...others] = match.routes as [
				BrigadeRoute,
				...BrigadeRoute[],
			];
			return {
				account,
				room: roomOnAny(match.routes),
				quotas: quotas.filter(({name, windowMinutes}) =>
					others.every(route =>
						route.quotas.some(
							other =>
								other.name === name && other.windowMinutes === windowMinutes,
						),
					),
				),
				quotasReadAt,
			};
		}

		case 'agent': {
			const stands = {agent: match.agent.name, effort: match.effort};
			const [route, ...others] = match.routes;
			if (!route || others.length > 0)
				return {...stands, room: {kind: 'unknown', why: 'ambiguous'}};
			return {
				...stands,
				account: route.account,
				room: roomOf(route),
				quotas: route.quotas,
				quotasReadAt: route.quotasReadAt,
			};
		}
	}
}

export function matchProfile(
	profile: ResolvedAgentProfile,
	agents: readonly BrigadeAgent[],
): ProfileMatch {
	// Another program that is only named `claude`.
	if (isClaudeCommand(profile.command) && !profile.isClaude)
		return {kind: 'none', why: 'no-match'};
	const command = commandName(profile.command) ?? '';
	const onHarness = agents.flatMap(agent =>
		agent.routes
			.filter(({harness}) => harness === command)
			.map(route => ({agent, route})),
	);
	// A wrapper such as `claude-local`, named as the agent it starts.
	const namesake = agents.find(({name}) => name === command);
	if (onHarness.length === 0 && !namesake)
		return {kind: 'none', why: 'no-match'};
	if (movesAccount(profile)) return {kind: 'none', why: 'other-account'};
	const effort = launchEffort(profile);
	if (onHarness.length === 0)
		return {
			kind: 'agent',
			agent: namesake!,
			effort,
			routes: namesake!.routes,
		};

	// The harness's own login is brigade's account of the harness's name, its
	// own or the user's in its place. Any other account is another login.
	const own = onHarness.filter(
		({route}) => route.builtIn || route.account === command,
	);
	if (own.length === 0) return {kind: 'none', why: 'no-match'};
	const model = launchModel(profile);
	if (model === '')
		return {kind: 'any-agent', routes: own.map(({route}) => route)};
	const family = modelFamily(command, model);
	const running = (wanted: string) =>
		own.find(({route}) => route.model === wanted);
	// An agent the user pinned to the same version comes before the family's own, and that before one pinned to another version.
	const run =
		running(model.replace(CONTEXT_SUFFIX, '')) ??
		running(family) ??
		own.find(({route}) => modelFamily(command, route.model) === family);
	return run
		? {kind: 'agent', agent: run.agent, effort, routes: [run.route]}
		: {kind: 'none', why: 'no-agent'};
}

/** Known only where every agent it may be has the same: brigade can't tell which model the harness starts on. */
function roomOnAny(routes: readonly BrigadeRoute[]): Room {
	const rooms = routes.map(route => roomOf(route));
	const [first] = rooms as [Room];
	const why = (room: Room) => (room.kind === 'unknown' ? room.why : undefined);
	if (rooms.some(room => room.kind !== first.kind || why(room) !== why(first)))
		return {kind: 'unknown', why: 'no-model'};
	if (first.kind !== 'limited') return first;
	const ends = rooms.map(room => (room.kind === 'limited' ? room.until : null));
	const known = ends.filter(at => at !== null);
	return {
		kind: 'limited',
		until: known.length === ends.length ? Math.max(...known) : null,
	};
}

/** Claude Code's `[1m]`. */
const CONTEXT_SUFFIX = /\[.*]$/;

const MODEL_FLAG = /(?:^|[\s'"])(?:--model|-m)(?:\s+|=)['"]?([^\s'"]+)/g;
const EFFORT_FLAG =
	/(?:^|[\s'"])(?:--effort|model_reasoning_effort)(?:\s+|=)['"]?([a-z]+)/g;

/** The command as a launch runs it, with its args and the flags of the profile's fields. */
const launchLine = (profile: ResolvedAgentProfile): string =>
	`${profile.command} ${profile.args}${renderAgentLaunchFlags(profile)}`;

/** The last of a repeated flag, which is the one the harnesses take. */
const flagIn = (
	profile: ResolvedAgentProfile,
	flag: RegExp,
): string | undefined => [...launchLine(profile).matchAll(flag)].at(-1)?.[1];

/** '' for the harness's default. */
const launchModel = (profile: ResolvedAgentProfile): string =>
	flagIn(profile, MODEL_FLAG) ?? (profile.modelArgs ? profile.model : '');

/** The effort a launch passes, in agy's case also as the end of its model id. */
const launchEffort = (profile: ResolvedAgentProfile): string | null =>
	flagIn(profile, EFFORT_FLAG) ??
	(commandName(profile.command) === 'agy'
		? AGY_EFFORT_SUFFIX_PATTERN.exec(launchModel(profile))?.[0].slice(1)
		: undefined) ??
	null;

/** Variables that give a harness another login, API key or server. */
const ACCOUNT_VARIABLES = [
	'HOME',
	'ANTHROPIC_BASE_URL',
	'ANTHROPIC_API_KEY',
	'ANTHROPIC_AUTH_TOKEN',
	'CLAUDE_CONFIG_DIR',
	'CLAUDE_CODE_OAUTH_TOKEN',
	'CLAUDE_CODE_USE_BEDROCK',
	'CLAUDE_CODE_USE_FOUNDRY',
	'CLAUDE_CODE_USE_VERTEX',
	'CODEX_HOME',
	'CODEX_API_KEY',
	'OPENAI_API_KEY',
	'OPENAI_BASE_URL',
	'GEMINI_API_KEY',
	'GOOGLE_API_KEY',
];

/** Codex's ways to another provider: `-c model_provider=…`, a config profile, or a local server. */
const CODEX_PROVIDER_ARGS =
	/\bmodel_provider\b|(?:^|\s)(?:--oss|--profile|-p)(?:[\s=]|$)/;

function movesAccount(profile: ResolvedAgentProfile): boolean {
	const env = {...profile.env, ...unwrapCommand(profile.command)?.env};
	return (
		ACCOUNT_VARIABLES.some(name => env[name]) ||
		(commandName(profile.command) === 'codex' &&
			CODEX_PROVIDER_ARGS.test(launchLine(profile)))
	);
}

/** A model whatever its version or effort: `claude-opus-5-6` and `opus[1m]` are `opus`, `gemini-4-neon-high` is `gemini-4-neon`. */
function modelFamily(harness: string, model: string): string {
	switch (harness) {
		case 'claude': {
			const id = model.replace(CONTEXT_SUFFIX, '');
			return /^claude-(?:\d+-)*([a-z]+)/.exec(id)?.[1] ?? id;
		}

		case 'agy': {
			return model.replace(AGY_EFFORT_SUFFIX_PATTERN, '');
		}

		default: {
			return model;
		}
	}
}
