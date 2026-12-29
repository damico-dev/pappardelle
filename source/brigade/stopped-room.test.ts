import {expect, test} from 'bun:test';
import {
	agentsReport as agentsJson,
	READ_AT,
	SESSION_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {testConfig} from '../../test/helpers/config-fixtures.ts';
import {getNamedAgentProfile} from '../config.ts';
import type {Brigade} from './port.ts';
import {agentsReport} from './schema.ts';
import {roomSince, stoppedRooms, type RoomRefresh} from './stopped-room.ts';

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
	let refreshed = false;
	return {
		asked,
		async capacity({refresh = false} = {}) {
			asked.push(refresh);
			refreshed ||= refresh;
			return {
				kind: 'read' as const,
				reading: {
					accounts: [],
					agents: agentsReport.parse(
						agentsJson({opus: refreshed ? fresh : last}),
					).agents,
					refreshFailures: [],
				},
			};
		},
	};
}

const STOPPED = (READ_AT + 60) * 1000;

/** Asks about a stop on a clock that `later` moves. */
function asking(fake: Pick<Brigade, 'capacity'>) {
	let ms = STOPPED;
	const rooms = stoppedRooms(() => new Date(ms));
	return {
		later(seconds: number) {
			ms += seconds * 1000;
		},
		ask: async (refresh: RoomRefresh, key = 'STA-1') =>
			rooms({key, since: STOPPED, profile}, fake, refresh),
	};
}

const NOT_READ = {kind: 'unknown', why: 'not-read'} as const;
const HELD = {kind: 'limited', until: SESSION_RESET * 1000} as const;

test('a reading from before the stop tells nothing, and one from after it settles the room', async () => {
	expect(await roomSince(STOPPED, profile, brigade({}))).toEqual(NOT_READ);
	expect(
		await roomSince(STOPPED, profile, brigade({quotas_read_at: READ_AT + 90})),
	).toEqual({kind: 'free'});
});

test('who waits has the quotas read again, once for every space that stopped', async () => {
	const fake = brigade({}, {...LIMITED, quotas_read_at: READ_AT + 90});
	const {ask} = asking(fake);
	expect(
		await Promise.all([ask('wait'), ask('wait', 'STA-2'), ask('wait')]),
	).toEqual([HELD, HELD, HELD]);
	expect(fake.asked).toEqual([false, true]);
	expect(await ask('none')).toEqual(HELD);
	expect(fake.asked.filter(Boolean)).toHaveLength(1);
});

test('a loop is not held up by a refresh, and reads what it found the next time', async () => {
	const fake = brigade({}, {...LIMITED, quotas_read_at: READ_AT + 90});
	let finish = () => {};
	const held = new Promise<void>(resolve => {
		finish = resolve;
	});
	const {ask} = asking({
		async capacity(options) {
			if (options?.refresh) await held;
			return fake.capacity(options);
		},
	});
	expect(await ask('behind')).toEqual(NOT_READ);
	finish();
	await Bun.sleep(0);
	expect(await ask('none')).toEqual(HELD);
});

test('a refresh that could not read the account is tried again, not at every ask', async () => {
	const fake = brigade({});
	const {ask, later} = asking(fake);
	const refreshes = () => fake.asked.filter(Boolean).length;
	expect(await ask('behind')).toEqual(NOT_READ);
	await Bun.sleep(0);
	expect(await ask('behind')).toEqual(NOT_READ);
	expect(refreshes()).toBe(1);
	expect(await ask('wait')).toEqual(NOT_READ);
	expect(refreshes()).toBe(1);
	later(60);
	expect(await ask('behind')).toEqual(NOT_READ);
	expect(refreshes()).toBe(2);
});

test('a limit brigade held before the stop outlives a refresh that fails', async () => {
	const fake = brigade(LIMITED);
	const {ask} = asking({
		...fake,
		capacity: async ({refresh = false} = {}) =>
			refresh
				? {kind: 'unreadable' as const, reason: 'timed out'}
				: fake.capacity(),
	});
	expect(await ask('wait')).toEqual(HELD);
});

test('a limit that lifts, and brigade turned on, are seen by a loop that asked before', async () => {
	let answer: 'off' | 'limited' | 'free' = 'off';
	const read = {
		limited: brigade({...LIMITED, quotas_read_at: READ_AT + 90}),
		free: brigade({quotas_read_at: READ_AT + 90}),
	};
	const {ask, later} = asking({
		capacity: async () =>
			answer === 'off' ? {kind: 'off' as const} : read[answer].capacity(),
	});
	expect(await ask('behind')).toEqual({kind: 'unknown', why: 'off'});
	answer = 'limited';
	later(10);
	expect(await ask('behind')).toEqual(HELD);
	answer = 'free';
	later(10);
	expect(await ask('behind')).toEqual({kind: 'free'});
});
