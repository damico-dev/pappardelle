// What `brigade capacity --json`, `agents --json` and `runs --json` print, as
// version 0.22.3 does for the built-in accounts and one local server.

type Json = Record<string, unknown>;

/** 2026-12-28T12:00:00Z, in the seconds brigade prints. */
export const READ_AT = 1_798_459_200;
const HOUR = 3600;
export const SESSION_RESET = READ_AT + 2 * HOUR;
export const WEEK_RESET = READ_AT + 40 * HOUR;

const AGY_MODELS = ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium'];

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
			account('claude', ['fable', 'opus', 'sonnet'], {
				quotas: [
					{name: 'Current session', used: 0.1, resets_at: SESSION_RESET},
					{
						name: 'Current week (all models)',
						used: 0.5,
						resets_at: WEEK_RESET,
					},
					{
						name: 'Current week (Fable)',
						used: 0.04,
						resets_at: WEEK_RESET,
						models: ['fable'],
					},
				],
				quotas_read_at: READ_AT,
				...over['claude'],
			}),
			account('codex', ['sol', 'astra'], {
				quotas: [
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
				],
				quotas_read_at: READ_AT,
				...over['codex'],
			}),
			account('agy', ['neon', 'helium'], {
				quotas: ['weekly', '5h'].map(named => ({
					name: 'Gemini Models',
					window: {named},
					used: 0.07,
					resets_at: named === '5h' ? SESSION_RESET : WEEK_RESET,
					models: AGY_MODELS,
				})),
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
	source = 'built-in',
): Json => ({
	account,
	harness,
	product: harness,
	model,
	efforts: [],
	source,
	state: 'free',
	running: 0,
});

export const AGENTS: Json[] = [
	{name: 'fable', free: true, routes: [route('claude', 'claude', 'fable')]},
	{
		name: 'opus',
		best_for: 'everyday work',
		free: true,
		routes: [route('claude', 'claude', 'opus')],
	},
	{name: 'sol', free: true, routes: [route('codex', 'codex', 'gpt-6.2-sol')]},
	{name: 'neon', free: true, routes: [route('agy', 'agy', 'gemini-4-neon')]},
	{
		name: 'claude-local',
		free: true,
		routes: [route('local', 'claude', 'local', 'user')],
	},
];

export const agentsReport = (agents = AGENTS): Json => ({
	agents,
	refresh_failures: [],
	roster_warnings: [],
});

/** Another login of the user's own, for an agent of brigade's. */
export const secondClaudeAccount = route('claude-2', 'claude', 'opus', 'user');
