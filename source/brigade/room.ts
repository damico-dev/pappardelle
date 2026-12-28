// How much room an agent profile has: which brigade account and model it runs
// on, and what that account has left for the model.

import type {AgentClass} from '../agent-class.ts';
import {
	agentProfileNames,
	getNamedAgentProfile,
	type PappardelleConfig,
	type ResolvedAgentProfile,
} from '../config.ts';
import {
	AGY_EFFORT_SUFFIX_PATTERN,
	commandName,
	unwrapCommand,
} from '../config-launch-flags.ts';
import type {
	BrigadeAccount,
	BrigadeOutcome,
	BrigadeRoute,
	CapacityReading,
	Limit,
	Quota,
} from './port.ts';

export type UnknownRoom =
	| 'off'
	| 'not-installed'
	| 'unreadable'
	/** No brigade account runs the profile's command. */
	| 'no-match'
	/** brigade has no agent of its `brigade_agent` name. */
	| 'no-agent'
	/** Several accounts could be the one it runs on. */
	| 'ambiguous'
	/** Its env, command or args move it to a login or server brigade can't tell. */
	| 'other-account'
	/** brigade never read the account's quotas. */
	| 'not-read'
	/** No window it read covers the model, or each has reset since. */
	| 'no-window';

export type Room =
	| {kind: 'free'}
	| {kind: 'low'}
	/** Null when nothing says when it resets. */
	| {kind: 'limited'; until: number | null}
	| {kind: 'unknown'; why: UnknownRoom};

export type ProfileRoom = {
	profile: string;
	agentClass: AgentClass | null;
	account: string | null;
	/** As brigade names it; null for the harness's default. */
	model: string | null;
	room: Room;
	/** Every quota window that covers the model. */
	quotas: Quota[];
	quotasReadAt: number | null;
};

/** The share of a window from which its account is low. */
export const LOW_SHARE = 0.8;

export function profileRooms(
	config: PappardelleConfig,
	outcome: BrigadeOutcome<CapacityReading>,
): ProfileRoom[] {
	return agentProfileNames(config).map(name => {
		const definition = config.agent_profiles?.[name];
		const profile = {
			profile: name,
			agentClass: definition?.class ?? null,
		};
		const match =
			outcome.kind === 'read'
				? matchProfile(
						getNamedAgentProfile(config, name),
						definition?.brigade_agent?.trim() ?? '',
						outcome.reading,
					)
				: ({kind: 'unmatched', why: outcome.kind} as const);
		if (match.kind === 'unmatched')
			return {
				...profile,
				account: null,
				model: null,
				room: {kind: 'unknown', why: match.why},
				quotas: [],
				quotasReadAt: null,
			};

		const {account, model} = match;
		const covers = (covered: string) =>
			model !== null && modelFamily(match.harness, covered) === model;
		const quotas = account.quotas.filter(
			({models}) => models?.some(covered => covers(covered)) ?? true,
		);
		const limits = account.limits.filter(
			limit => limit.model === null || covers(limit.model),
		);
		return {
			...profile,
			account: account.name,
			model,
			room: roomOf(account, quotas, limits),
			quotas,
			quotasReadAt: account.quotasReadAt,
		};
	});
}

type Match =
	| {
			kind: 'matched';
			account: BrigadeAccount;
			harness: string;
			model: string | null;
	  }
	| {
			kind: 'unmatched';
			why: 'no-match' | 'no-agent' | 'ambiguous' | 'other-account';
	  };

function matchProfile(
	profile: ResolvedAgentProfile,
	brigadeAgent: string,
	{accounts, agents}: CapacityReading,
): Match {
	const matched = (route: BrigadeRoute, model: string): Match => {
		const account = accounts.find(({name}) => name === route.account);
		return account
			? {
					kind: 'matched',
					account,
					harness: route.harness,
					model: modelFamily(route.harness, model) || null,
				}
			: {kind: 'unmatched', why: 'no-match'};
	};

	if (brigadeAgent !== '') {
		const agent = agents.find(({name}) => name === brigadeAgent);
		if (!agent) return {kind: 'unmatched', why: 'no-agent'};
		// Which login a wrapper or a moved profile uses can't be told, so none of
		// several is preferred.
		const route = isOneAccount(agent.routes) ? agent.routes[0] : undefined;
		return route
			? matched(route, route.model)
			: {kind: 'unmatched', why: 'ambiguous'};
	}

	const harness = commandName(profile.command);
	const routes = agents
		.flatMap(agent => agent.routes)
		.filter(route => route.harness === harness);
	if (routes.length === 0) return {kind: 'unmatched', why: 'no-match'};
	if (movesAccount(profile)) return {kind: 'unmatched', why: 'other-account'};
	const model = launchModel(profile);
	const route =
		onOneAccount(routes) ??
		onOneAccount(
			routes.filter(
				route =>
					modelFamily(route.harness, route.model) ===
					modelFamily(route.harness, model),
			),
		);
	return route ? matched(route, model) : {kind: 'unmatched', why: 'ambiguous'};
}

const MODEL_FLAG = /(?:^|\s)(?:--model|-m)(?:\s+|=)['"]?([^\s'"]+)/;

/** The model a launch passes: its `model`, or else a flag written out in its command or args; '' for the harness's default. */
function launchModel({
	model,
	modelArgs,
	command,
	args,
	extraArgs,
}: ResolvedAgentProfile): string {
	return (
		(modelArgs && model.trim()) ||
		(MODEL_FLAG.exec([command, args, ...extraArgs].join(' '))?.[1] ?? '')
	);
}

const isOneAccount = (routes: readonly BrigadeRoute[]): boolean =>
	new Set(routes.map(({account}) => account)).size === 1;

/** A route when all are on one account, or all on brigade's own accounts are: the login a harness starts with unless told otherwise. */
function onOneAccount(
	routes: readonly BrigadeRoute[],
): BrigadeRoute | undefined {
	const builtIn = routes.filter(route => route.builtIn);
	return [routes, builtIn].find(some => isOneAccount(some))?.[0];
}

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
			CODEX_PROVIDER_ARGS.test(`${profile.command} ${profile.args}`))
	);
}

/** A model whatever its version or effort: `claude-opus-5-6` and `opus[1m]` are `opus`, `gemini-4-neon-high` is `gemini-4-neon`. */
function modelFamily(harness: string, model: string): string {
	switch (harness) {
		case 'claude': {
			const id = model.replace(/\[.*]$/, '');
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

function roomOf(
	account: BrigadeAccount,
	quotas: readonly Quota[],
	limits: readonly Limit[],
): Room {
	const resets = [
		...limits.map(({lifts}) => (lifts.kind === 'at' ? lifts.at : null)),
		// One used up with no reset time counts only as the limit brigade makes
		// of it, which ends with its backoff.
		...quotas.flatMap(({used, resetsAt}) =>
			used >= 1 && resetsAt !== null ? [resetsAt] : [],
		),
	];
	if (resets.length > 0) {
		const known = resets.filter(at => at !== null);
		return {
			kind: 'limited',
			until: known.length === resets.length ? Math.max(...known) : null,
		};
	}

	if (quotas.some(({used}) => used >= LOW_SHARE)) return {kind: 'low'};
	// A local server has no quotas: one serving a model can take a session.
	if (quotas.length > 0 || account.serving.length > 0) return {kind: 'free'};
	return {
		kind: 'unknown',
		why: account.quotasReadAt === null ? 'not-read' : 'no-window',
	};
}
