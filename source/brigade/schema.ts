// brigade's `--json` output, parsed into the port's types. Fields it doesn't
// know are ignored, and a route state or a limit's end it doesn't know is
// `unknown`: brigade is released on its own schedule.

import {z} from 'zod';
import {AGENT_CLASSES} from './agent-class.ts';
import type {
	BrigadeAccount,
	BrigadeAgent,
	BrigadeRoute,
	BrigadeRun,
	Limit,
	Quota,
	RouteState,
} from './port.ts';

const time = z.number().transform(seconds => seconds * 1000);

const windowLength = z.object({
	minutes: z.number().optional(),
	named: z.string().optional(),
});
type WindowLength = z.infer<typeof windowLength>;

const FIVE_HOURS = 5 * 60;
const WEEK = 7 * 24 * 60;

/** agy says `5h` or `weekly`. Claude Code gives no window: its name for the quota says which it is. */
function minutesOf(
	name: string,
	{minutes, named}: WindowLength = {},
): number | null {
	if (minutes !== undefined) return minutes;
	if (named === '5h' || /^current session\b/i.test(name)) return FIVE_HOURS;
	if (named === 'weekly' || /^current week\b/i.test(name)) return WEEK;
	return null;
}

const quota = z
	.object({
		name: z.string(),
		window: windowLength.optional(),
		used: z.number(),
		resets_at: time.optional(),
		models: z.array(z.string()).optional(),
	})
	.transform(
		({name, window, used, resets_at, models}): Quota => ({
			name,
			windowMinutes: minutesOf(name, window),
			used,
			resetsAt: resets_at ?? null,
			models: models ?? null,
		}),
	);

const limit = z
	.object({
		model: z.string().optional(),
		message: z.string().optional(),
		quota: z
			.object({name: z.string(), window: windowLength.optional()})
			.optional(),
		until: time.optional(),
		retry_at: time.optional(),
		probe: z.string().optional(),
	})
	.transform((given): Limit => {
		const {until, retry_at: retryAt, probe} = given;
		const lifts: Limit['lifts'] =
			until !== undefined
				? {kind: 'at', at: until}
				: retryAt !== undefined
					? {kind: 'retry', at: retryAt}
					: probe !== undefined
						? {kind: 'probe', run: probe}
						: {kind: 'unknown'};

		return {
			model: given.model ?? null,
			cause: given.quota
				? {
						kind: 'quota',
						name: given.quota.name,
						windowMinutes: minutesOf(given.quota.name, given.quota.window),
					}
				: {kind: 'message', text: given.message ?? ''},
			lifts,
		};
	});

const held = z.object({limit: limit.optional()});

const account = z
	.object({
		account: z.string(),
		agents: z.array(held),
		limit: limit.optional(),
		other_limits: z.array(held).default([]),
		quotas: z.array(quota).default([]),
		quotas_read_at: time.optional(),
		serving: z.array(z.string()).default([]),
		running: z.number(),
		waiting: z.number(),
		max_runs: z.number().optional(),
	})
	.transform((given): BrigadeAccount => {
		// A limit on the whole account is on each of its agents too.
		const limits = new Map(
			[given, ...given.agents, ...given.other_limits].flatMap(({limit}) =>
				limit ? [[JSON.stringify(limit), limit] as const] : [],
			),
		);
		return {
			name: given.account,
			quotas: given.quotas,
			quotasReadAt: given.quotas_read_at ?? null,
			limits: [...limits.values()],
			serving: given.serving,
			running: given.running,
			waiting: given.waiting,
			maxRuns: given.max_runs ?? null,
		};
	});

export const capacityReport = z.object({
	accounts: z.array(account),
	refresh_failures: z
		.array(z.object({account: z.string(), message: z.string()}))
		.default([]),
});

const routeState = z
	.discriminatedUnion('state', [
		z.object({state: z.enum(['free', 'full'])}),
		z.object({state: z.enum(['limited', 'probing']), limit}),
		z.object({state: z.literal('unset_var'), var: z.string()}),
	])
	.transform((given): RouteState => {
		if ('limit' in given) return {kind: 'held', limit: given.limit};
		if ('var' in given) return {kind: 'unset-var', variable: given.var};
		return {kind: given.state};
	});

const route = z
	.looseObject({
		account: z.string(),
		harness: z.string(),
		model: z.string(),
		effort: z.string().optional(),
		efforts: z.array(z.string()),
		source: z.string(),
		quotas: z.array(quota).default([]),
		quotas_read_at: time.optional(),
		serving: z.array(z.string()).default([]),
	})
	.transform((given): BrigadeRoute => {
		const state = routeState.safeParse(given);
		return {
			account: given.account,
			harness: given.harness,
			model: given.model,
			effort: given.effort ?? null,
			efforts: given.efforts,
			builtIn: given.source === 'built-in',
			state: state.success ? state.data : {kind: 'unknown'},
			quotas: given.quotas,
			quotasReadAt: given.quotas_read_at ?? null,
			serving: given.serving,
		};
	});

const agent = z
	.object({
		name: z.string(),
		class: z.unknown().optional(),
		best_for: z.string().optional(),
		free: z.boolean(),
		routes: z.array(route),
	})
	.transform(
		({name, class: given, best_for, free, routes}): BrigadeAgent => ({
			name,
			agentClass: AGENT_CLASSES.find(known => known === given) ?? null,
			bestFor: best_for ?? null,
			free,
			routes,
		}),
	);

export const agentsReport = z.object({agents: z.array(agent)});

export const runsReport = z
	.array(
		z.object({
			id: z.string(),
			agent: z.string(),
			account: z.string(),
			state: z.string(),
			started_at: time,
			cwd: z.string(),
			started_in: z.string().optional(),
		}),
	)
	.transform(runs =>
		runs.flatMap(({started_at, started_in, state, ...run}): BrigadeRun[] =>
			state === 'waiting' || state === 'running'
				? [
						{
							...run,
							state,
							startedAt: started_at,
							startedIn: started_in ?? null,
						},
					]
				: [],
		),
	);
