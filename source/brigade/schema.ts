// brigade's `--json` output, parsed into the port's types. Fields and states
// it doesn't know are ignored.

import {z} from 'zod';
import type {
	BrigadeAccount,
	BrigadeAgent,
	BrigadeRun,
	Limit,
	Quota,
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
	.transform((given, context): Limit => {
		const {until, retry_at: retryAt, probe} = given;
		const lifts: Limit['lifts'] | undefined =
			until !== undefined
				? {kind: 'at', at: until}
				: retryAt !== undefined
					? {kind: 'retry', at: retryAt}
					: probe !== undefined
						? {kind: 'probe', run: probe}
						: undefined;
		if (!lifts) {
			context.addIssue({code: 'custom', message: 'a limit with no end'});
			return z.NEVER;
		}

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
		state: z.string(),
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
			everyModelLimited: given.state === 'every_model_limited',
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

const agent = z
	.object({
		name: z.string(),
		best_for: z.string().optional(),
		free: z.boolean(),
		routes: z.array(
			z.object({
				account: z.string(),
				harness: z.string(),
				model: z.string(),
				source: z.string(),
			}),
		),
	})
	.transform(
		({name, best_for, free, routes}): BrigadeAgent => ({
			name,
			bestFor: best_for ?? null,
			free,
			routes: routes.map(({source, ...route}) => ({
				...route,
				builtIn: source === 'built-in',
			})),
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
