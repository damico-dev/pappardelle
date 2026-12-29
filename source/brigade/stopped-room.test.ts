import {expect, test} from 'bun:test';
import {
	agentsReport as agentsJson,
	READ_AT,
	SESSION_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {testConfig} from '../../test/helpers/config-fixtures.ts';
import {getNamedAgentProfile} from '../config.ts';
import {agentsReport} from './schema.ts';
import {roomSince} from './stopped-room.ts';

const LIMITED = {
	state: 'limited',
	limit: {since: READ_AT, message: 'quota reached', until: SESSION_RESET},
};
const profile = getNamedAgentProfile(
	testConfig({
		agent_profiles: {opus: {command: 'claude', model: 'claude-opus-5-6'}},
	}),
	'opus',
);

/** brigade with `last` as its reading until it is refreshed. */
function brigade(last: Record<string, unknown>, fresh = last) {
	const asked: boolean[] = [];
	return {
		asked,
		async capacity({refresh = false} = {}) {
			asked.push(refresh);
			return {
				kind: 'read' as const,
				reading: {
					accounts: [],
					agents: agentsReport.parse(agentsJson({opus: refresh ? fresh : last}))
						.agents,
					refreshFailures: [],
				},
			};
		},
	};
}

const STOPPED = (READ_AT + 60) * 1000;

test('a reading from before the stop is read again, once', async () => {
	const old = brigade({}, {...LIMITED, quotas_read_at: READ_AT + 90});
	expect(await roomSince(STOPPED, profile, old)).toEqual({
		kind: 'limited',
		until: SESSION_RESET * 1000,
	});
	expect(old.asked).toEqual([false, true]);

	const current = brigade({quotas_read_at: READ_AT + 90});
	expect(await roomSince(STOPPED, profile, current)).toEqual({kind: 'free'});
	expect(current.asked).toEqual([false]);
});

test('room from before the stop tells nothing when the account could not be read again', async () => {
	expect(await roomSince(STOPPED, profile, brigade({}))).toEqual({
		kind: 'unknown',
		why: 'not-read',
	});
	const listed = brigade({});
	expect(await roomSince(STOPPED, profile, listed, {refresh: false})).toEqual({
		kind: 'unknown',
		why: 'not-read',
	});
	expect(listed.asked).toEqual([false]);
});
