// What `brigade capacity --json`, `agents --json` and `runs --json` print, as
// version 0.23.0 does for the built-in accounts and one local server.

type Json = Record<string, unknown>;

/** 2026-12-28T12:00:00Z, in the seconds brigade prints. */
export const READ_AT = 1_798_459_200;
const HOUR = 3600;
export const SESSION_RESET = READ_AT + 2 * HOUR;
export const WEEK_RESET = READ_AT + 40 * HOUR;

const AGY_MODELS = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium'];

const CLAUDE_QUOTAS = [
	{name: 'Current session', used: 0.1, resets_at: SESSION_RESET},
	{name: 'Current week (all models)', used: 0.5, resets_at: WEEK_RESET},
];
const FABLE_QUOTA = {
	name: 'Current week (Fable)',
	used: 0.04,
	resets_at: WEEK_RESET,
	models: ['fable'],
};
const CODEX_QUOTAS = [
	{
		name: 'codex',
		window: {minutes: 300},
		used: 0.06,
		resets_at: SESSION_RESET,
	},
	{
		name: 'codex',
		window: {minutes: 10_080},
		used: 0.02,
		resets_at: WEEK_RESET,
	},
];
const AGY_QUOTAS = ['weekly', '5h'].map(named => ({
	name: 'Gemini Models',
	window: {named},
	used: 0.07,
	resets_at: named === '5h' ? SESSION_RESET : WEEK_RESET,
	models: AGY_MODELS,
}));

const account = (name: string, agents: string[], rest: Json): Json => ({
	account: name,
	agents: agents.map(name => ({name, model: name, state: 'free'})),
	running: 0,
	waiting: 0,
	state: 'free',
	...rest,
});

/** Every account read and with room; `over` replaces keys of the account it names. */
export function capacityReport(over: Record<string, Json> = {}): Json {
	return {
		accounts: [
			account('claude', ['fable', 'opus', 'sonnet', 'haiku'], {
				quotas: [...CLAUDE_QUOTAS, FABLE_QUOTA],
				quotas_read_at: READ_AT,
				...over['claude'],
			}),
			account('codex', ['sol', 'astra', 'luna'], {
				quotas: CODEX_QUOTAS,
				quotas_read_at: READ_AT,
				...over['codex'],
			}),
			account('agy', ['neon', 'helium'], {
				quotas: AGY_QUOTAS,
				quotas_read_at: READ_AT,
				...over['agy'],
			}),
			account('local', ['claude-local'], {
				max_runs: 4,
				serving: ['muse-glimmer-1.5-30b'],
				...over['local'],
			}),
		],
		refresh_failures: [],
		roster_warnings: [],
	};
}

const route = (
	account: string,
	harness: string,
	model: string,
	rest: Json = {},
): Json => ({
	account,
	harness,
	product: harness,
	model,
	efforts: ['low', 'medium', 'high'],
	source: 'built-in',
	state: 'free',
	running: 0,
	quotas_read_at: READ_AT,
	...rest,
});

const claude = (model: string, quotas: Json[] = CLAUDE_QUOTAS): Json =>
	route('claude', 'claude', model, {quotas});

const AGENTS: Json[] = [
	{
		name: 'fable',
		class: 'deep',
		free: true,
		routes: [claude('fable', [...CLAUDE_QUOTAS, FABLE_QUOTA])],
	},
	{
		name: 'opus',
		class: 'standard',
		best_for: 'everyday work',
		free: true,
		routes: [claude('opus')],
	},
	{
		name: 'haiku',
		class: 'fast',
		best_for: 'cheap tasks',
		free: true,
		routes: [claude('haiku')],
	},
	{
		name: 'sol',
		class: 'standard',
		free: true,
		routes: [route('codex', 'codex', 'gpt-6.2-sol', {quotas: CODEX_QUOTAS})],
	},
	{
		name: 'luna',
		class: 'fast',
		free: true,
		routes: [route('codex', 'codex', 'gpt-6-luna', {quotas: CODEX_QUOTAS})],
	},
	{
		name: 'neon',
		class: 'standard',
		free: true,
		routes: [route('agy', 'agy', 'gemini-4-neon', {quotas: AGY_QUOTAS})],
	},
	{
		name: 'claude-local',
		free: true,
		routes: [
			route('local', 'claude', 'local', {
				source: 'user',
				effort: 'high',
				quotas_read_at: undefined,
				serving: ['muse-glimmer-1.5-30b'],
			}),
		],
	},
];

/** The roster, every route with room; `over` replaces keys of the first route of the agent it names, and `more` adds routes to one. */
export const agentsReport = (
	over: Record<string, Json> = {},
	more: Record<string, Json[]> = {},
): Json => ({
	agents: AGENTS.map(agent => {
		const name = agent['name'] as string;
		const [first, ...others] = agent['routes'] as Json[];
		return {
			...agent,
			routes: [{...first, ...over[name]}, ...others, ...(more[name] ?? [])],
		};
	}),
	refresh_failures: [],
	roster_warnings: [],
});

/** Another login of the user's own, for an agent of brigade's. */
export const secondClaudeAccount = route('claude-2', 'claude', 'opus', {
	source: 'user',
	quotas: [
		{name: 'Current week (all models)', used: 0.9, resets_at: WEEK_RESET},
	],
});
