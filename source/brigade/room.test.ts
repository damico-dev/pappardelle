import {expect, test} from 'bun:test';
import {
	agentsReport as agentsJson,
	READ_AT,
	secondClaudeAccount,
	SESSION_RESET,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {agentRooms, type Room} from './room.ts';
import {agentsReport} from './schema.ts';

const rooms = (...given: Parameters<typeof agentsJson>) =>
	agentRooms(agentsReport.parse(agentsJson(...given)).agents);

/** The room of the agent's first route, with these keys of it replaced. */
const roomWith = (
	agent: string,
	route: NonNullable<Parameters<typeof agentsJson>[0]>[string],
): Room =>
	rooms({[agent]: route}).find(each => each.agent === agent)!.routes[0]!.room;

const FREE: Room = {kind: 'free'};
const week = (used: number, resets_at?: number) => ({
	name: 'Current week (all models)',
	used,
	...(resets_at === undefined ? {} : {resets_at}),
});

test('each agent has its class and a room on each account, in roster order', () => {
	const found = rooms({}, {opus: [secondClaudeAccount]});
	expect(
		found.map(({agent, agentClass, routes}) => [
			agent,
			agentClass,
			routes.map(({account, model, room}) => [account, model, room.kind]),
		]),
	).toStrictEqual([
		['fable', 'deep', [['claude', 'fable', 'free']]],
		[
			'opus',
			'standard',
			[
				['claude', 'opus', 'free'],
				['claude-2', 'opus', 'low'],
			],
		],
		['haiku', 'fast', [['claude', 'haiku', 'free']]],
		['sol', 'standard', [['codex', 'gpt-6.2-sol', 'free']]],
		['luna', 'fast', [['codex', 'gpt-6-luna', 'free']]],
		['neon', 'standard', [['agy', 'gemini-4-neon', 'free']]],
		['claude-local', null, [['local', 'local', 'free']]],
	]);
	const [fable] = found;
	expect(fable!.routes[0]).toMatchObject({
		effort: null,
		efforts: ['low', 'medium', 'high'],
		quotasReadAt: READ_AT * 1000,
	});
	expect(
		fable!.routes[0]!.quotas.map(({windowMinutes}) => windowMinutes),
	).toStrictEqual([300, 10_080, 10_080]);
});

test('a class brigade or its roster does not give, or one unknown here, is null', () => {
	const classes = (given: unknown) =>
		agentsReport.parse({
			agents: [{name: 'opus', class: given, free: true, routes: []}],
		}).agents[0]!.agentClass;
	for (const known of ['deep', 'standard', 'light', 'fast'] as const)
		expect(classes(known)).toBe(known);
	expect(classes(undefined)).toBeNull();
	expect(classes('heavy')).toBeNull();
});

test('a window at 80% makes the route low', () => {
	expect(roomWith('opus', {quotas: [week(0.79, WEEK_RESET)]})).toStrictEqual(
		FREE,
	);
	expect(roomWith('opus', {quotas: [week(0.8, WEEK_RESET)]})).toStrictEqual({
		kind: 'low',
	});
});

test('a route brigade holds is limited until the limit lifts, or with no end', () => {
	const held = (state: string, lifts: object) =>
		roomWith('opus', {
			state,
			limit: {since: READ_AT, message: 'quota reached', ...lifts},
		});
	expect(held('limited', {until: SESSION_RESET})).toStrictEqual({
		kind: 'limited',
		until: SESSION_RESET * 1000,
	});
	expect(held('limited', {retry_at: SESSION_RESET})).toStrictEqual({
		kind: 'limited',
		until: null,
	});
	expect(held('probing', {probe: 'sol-000001'})).toStrictEqual({
		kind: 'limited',
		until: null,
	});
});

test('a used-up window with no reset time is only low once brigade tries it again', () => {
	expect(roomWith('opus', {quotas: [week(1)]})).toStrictEqual({kind: 'low'});
});

test("an account at brigade's own run limit has the room its windows give", () => {
	expect(roomWith('opus', {state: 'full', max_runs: 1})).toStrictEqual(FREE);
	expect(
		roomWith('opus', {state: 'full', quotas: [week(0.9, WEEK_RESET)]}),
	).toStrictEqual({kind: 'low'});
});

test('a route with nothing read, or that cannot start, is unknown, never free', () => {
	for (const [route, why] of [
		[{quotas: [], quotas_read_at: undefined}, 'not-read'],
		[{state: 'unset_var', var: 'LAB_URL'}, 'unset-var'],
	] as const)
		expect(roomWith('opus', route)).toStrictEqual({kind: 'unknown', why});
});

test('a state or a limit this build does not know leaves only that route unknown', () => {
	for (const opus of [
		{state: 'paused'},
		{state: 'limited', limit: {since: READ_AT, message: 'x', lifted_by: 'you'}},
		{state: 'limited', limit: 'soon'},
	])
		expect(
			rooms({opus})
				.slice(0, 2)
				.map(({routes}) => routes[0]!.room),
		).toStrictEqual([FREE, {kind: 'unknown', why: 'unknown-state'}]);
});
