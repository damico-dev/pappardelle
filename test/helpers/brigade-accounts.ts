import {capacityReport as reportSchema} from '../../source/brigade/schema.ts';
import type {Capacity} from '../../source/brigade/capacity-feed.ts';
import {
	capacityReport,
	READ_AT,
	SESSION_RESET,
	WEEK_RESET,
} from './brigade-reports.ts';

type Json = Record<string, unknown>;

const agy = (name: string, models: string[], used: number): Json[] =>
	['weekly', '5h'].map(named => ({
		name,
		window: {named},
		used,
		resets_at: named === '5h' ? SESSION_RESET : WEEK_RESET,
		models,
	}));

/** The Fable week of a Claude account, and the week of all its models. */
const claudeWeeks = (fable: number): Json => ({
	quotas: [
		{name: 'Current week (all models)', used: 0.5, resets_at: WEEK_RESET},
		{
			name: 'Current week (Fable)',
			used: fable,
			resets_at: WEEK_RESET,
			models: ['fable'],
		},
	],
});

const AGY = {
	quotas: [
		...agy('Gemini Models', ['gemini-4-neon', 'gemini-helium'], 0.07),
		...agy('Claude and GPT models', ['claude-opus'], 0),
	],
};

const usedUp = (name: string, until: number, rest: Json = {}): Json => ({
	since: READ_AT,
	quota: {name, ...rest},
	until,
});

/** What brigade reports of an account without a 5h window, one with both and one of two model groups. */
export const REPORTS = {
	free: capacityReport({claude: claudeWeeks(0.04), agy: AGY}),
	low: capacityReport({claude: claudeWeeks(0.91), agy: AGY}),
	limited: capacityReport({
		claude: claudeWeeks(0.91),
		codex: {
			state: 'limited',
			limit: usedUp('codex', SESSION_RESET, {window: {minutes: 300}}),
		},
		agy: {
			...AGY,
			// brigade gives the limit on each model the quota covers.
			agents: ['neon', 'helium'].map((name, index) => ({
				name,
				state: 'limited',
				limit: {
					model: index === 0 ? 'gemini-4-neon' : 'gemini-helium',
					...usedUp('Gemini Models', WEEK_RESET, {window: {named: 'weekly'}}),
				},
			})),
		},
	}),
	old: capacityReport({
		claude: {...claudeWeeks(0.04), quotas_read_at: READ_AT - 3 * 3600},
		codex: {quotas_read_at: READ_AT - 3 * 3600},
		agy: {...AGY, quotas_read_at: READ_AT - 3 * 3600},
	}),
};

export type OnCapacity = Extract<Capacity, {kind: 'on'}>;

export const capacityOf = (
	report: unknown,
	rest: Partial<OnCapacity> = {},
): OnCapacity => ({
	kind: 'on',
	accounts: reportSchema.parse(report).accounts,
	refreshFailures: [],
	refreshing: false,
	runs: null,
	problems: {},
	...rest,
});
