import {expect, test} from 'bun:test';
import {capacityOf} from '../../test/helpers/brigade-accounts.ts';
import {
	capacityReport,
	READ_AT,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {accountGroups} from './account-groups.ts';

test('a limit of a window that has reset stays with the models of the other one', () => {
	const week = (models?: string[]) => ({
		name: 'Shared',
		window: {named: 'weekly'},
		used: 0.2,
		resets_at: WEEK_RESET,
		models,
	});
	const limit = {
		model: 'gemini-4-neon',
		since: READ_AT,
		quota: {name: 'Shared', window: {named: '5h'}},
		probe: 'neon-000001',
	};
	const groupsOf = (models?: string[]) =>
		accountGroups(
			capacityOf(
				capacityReport({
					agy: {
						quotas: [week(models)],
						agents: [{name: 'neon', state: 'limited', limit}],
					},
				}),
			).accounts!.find(({name}) => name === 'agy')!,
		).map(({models, limits}) => [models?.full ?? null, limits.length]);
	expect(groupsOf()).toStrictEqual([[null, 1]]);
	expect(groupsOf(['gemini-4-neon'])).toStrictEqual([['shared', 1]]);
});
