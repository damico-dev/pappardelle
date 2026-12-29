import {expect, test} from 'bun:test';
import {rosterAgents} from '../../test/helpers/roster.ts';
import {
	agentsReport as agentsJson,
	READ_AT,
	secondClaudeAccount,
	SESSION_RESET,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import type {AgentProfileConfig, PappardelleConfig} from '../config.ts';
import type {BrigadeOutcome, CapacityReading} from './port.ts';
import {profileRoom, profileRooms, type ProfileRoom} from './profile-rooms.ts';
import type {UnknownRoom} from './room.ts';
import {rosterProfile} from './roster-profile.ts';
import {agentsReport} from './schema.ts';

const configOf = (
	agent_profiles: Record<string, AgentProfileConfig>,
): PappardelleConfig => ({version: 1, profiles: {}, agent_profiles});

const read = (
	...given: Parameters<typeof agentsJson>
): BrigadeOutcome<CapacityReading> => ({
	kind: 'read',
	reading: {
		accounts: [],
		agents: agentsReport.parse(agentsJson(...given)).agents,
		refreshFailures: [],
	},
});

function matched(
	definition: AgentProfileConfig,
	outcome = read(),
): Pick<ProfileRoom, 'agent' | 'effort' | 'account' | 'room'> {
	const {agent, effort, account, room} = profileRooms(
		configOf({tried: definition}),
		outcome,
	).find(({profile}) => profile === 'tried')!;
	return {agent, effort, account, room};
}

const unknown = (why: UnknownRoom): ReturnType<typeof matched> => ({
	agent: null,
	effort: null,
	account: null,
	room: {kind: 'unknown', why},
});

test('a profile stands for the agent of its model, at its effort, with the room of that route', () => {
	const outcome = read({
		opus: {quotas: [{name: 'Current week (all models)', used: 0.9}]},
	});
	const stands = (definition: AgentProfileConfig) => {
		const {agent, effort, account, room} = matched(definition, outcome);
		return [agent, effort, account, room.kind];
	};
	expect(
		stands({command: 'claude', model: 'opus', effort: 'ultra'}).slice(0, 2),
	).toStrictEqual(['opus', null]);
	expect(stands({command: 'claude', model: 'claude-opus-5-6'})).toStrictEqual([
		'opus',
		null,
		'claude',
		'low',
	]);
	expect(
		stands({
			command: 'env A=1 claude',
			is_claude: true,
			model: 'opus[1m]',
			effort: 'high',
		}),
	).toStrictEqual(['opus', 'high', 'claude', 'low']);
	expect(stands({command: 'claude', model: 'fable'})).toStrictEqual([
		'fable',
		null,
		'claude',
		'free',
	]);
	expect(
		stands({command: 'codex', model: 'gpt-6.2-sol', effort: 'high'}),
	).toStrictEqual(['sol', 'high', 'codex', 'free']);
	expect(stands({command: 'agy', model: 'gemini-4-neon-high'})).toStrictEqual([
		'neon',
		'high',
		'agy',
		'free',
	]);
	expect(
		stands({command: 'agy', model: 'gemini-4-neon', effort: 'low'}),
	).toStrictEqual(['neon', 'low', 'agy', 'free']);
});

test('a model or effort written as a flag counts as the one of the profile', () => {
	for (const [definition, agent, effort] of [
		[{command: 'claude', args: '--model fable --effort low'}, 'fable', 'low'],
		[{command: "claude --model='claude-fable-5-2'"}, 'fable', null],
		[{command: 'claude', model: 'opus', args: '--model sonnet'}, 'opus', null],
		[
			{
				command: 'codex',
				args: '-m gpt-6.2-sol -c model_reasoning_effort="high"',
			},
			'sol',
			'high',
		],
	] as const)
		expect(matched(definition)).toMatchObject({agent, effort});
});

test("a profile's own argument templates count as they are launched", () => {
	const templated = (model_args: string) =>
		matched({command: 'codex', model: '6.2-sol', model_args});
	expect(
		templated('-m gpt-{model} -c model_reasoning_effort=high'),
	).toMatchObject({agent: 'sol', effort: 'high'});
	expect(templated('-m gpt-{model} -c model_provider=local')).toStrictEqual(
		unknown('other-account'),
	);
});

test("the claude: block's extra args come after a profile's model", () => {
	const config = configOf({opus: {command: 'claude', model: 'opus'}});
	const room = profileRooms(
		{...config, claude: {extra_args: ['--model=fable']}},
		read(),
	).find(({profile}) => profile === 'opus')!;
	expect(room.agent).toBe('fable');
});

test('an agent pinned to the version a profile names comes first, and one pinned to another last', () => {
	const pinned = {account: 'claude', model: 'claude-opus-5-6'};
	const agentOf = (model: string, over: Parameters<typeof read>[0]) =>
		matched({command: 'claude', model}, read(over)).agent;
	expect(agentOf('claude-opus-5-6[1m]', {'claude-local': pinned})).toBe(
		'claude-local',
	);
	expect(agentOf('claude-opus-5-5', {fable: pinned})).toBe('opus');
	expect(agentOf('opus', {opus: pinned})).toBe('opus');
});

test('a wrapper stands for the agent it is named as, not for being Claude Code', () => {
	expect(
		matched({command: '~/bin/claude-local', is_claude: true, effort: 'low'}),
	).toStrictEqual({
		agent: 'claude-local',
		effort: 'low',
		account: 'local',
		room: {kind: 'free'},
	});
	for (const definition of [
		{command: 'my-claude', is_claude: true},
		{command: '/opt/other/claude', is_claude: false},
	])
		expect(matched(definition)).toStrictEqual(unknown('no-match'));
});

test('a wrapper whose agent runs on several accounts may be on any of them', () => {
	expect(
		matched(
			{command: 'claude-local'},
			read({}, {'claude-local': [secondClaudeAccount]}),
		),
	).toStrictEqual({
		agent: 'claude-local',
		effort: null,
		account: null,
		room: {kind: 'unknown', why: 'ambiguous'},
	});
});

test('a profile that moves to another login or server stands for no agent', () => {
	const moved: AgentProfileConfig[] = [
		{command: 'claude', env: {ANTHROPIC_BASE_URL: 'http://localhost:1'}},
		{command: 'CLAUDE_CONFIG_DIR=~/.claude-2 claude'},
		{command: 'codex', env: {CODEX_HOME: '/codex-2'}},
		{command: 'codex', args: '-c model_provider=local'},
		{command: 'claude-local', env: {ANTHROPIC_BASE_URL: 'http://localhost:1'}},
	];
	for (const definition of moved)
		expect(matched(definition)).toStrictEqual(unknown('other-account'));
});

test("a command is matched only on its own login: brigade's account, or the user's entry in its place", () => {
	const plain = {command: 'claude', model: 'opus'};
	expect(matched(plain, read({}, {opus: [secondClaudeAccount]})).account).toBe(
		'claude',
	);
	const only = (account: string) => {
		const user = {account, source: 'user'};
		return read({opus: user, fable: user, haiku: user});
	};
	expect(matched(plain, only('claude')).account).toBe('claude');
	expect(matched(plain, only('claude-work'))).toStrictEqual(
		unknown('no-match'),
	);
});

test('a model no agent of the roster runs is named as the reason', () => {
	expect(matched({command: 'claude', model: 'mythos'})).toStrictEqual(
		unknown('no-agent'),
	);
});

test('a profile that names no model has a room only where every agent on its account has the same', () => {
	const held = (until: number) => ({
		state: 'limited',
		limit: {since: READ_AT, message: 'slow down', until},
	});
	const plain = (...given: Parameters<typeof read>) =>
		matched({command: 'claude'}, read(...given));
	expect(plain()).toStrictEqual({
		agent: null,
		effort: null,
		account: 'claude',
		room: {kind: 'free'},
	});
	const differs: ProfileRoom['room'] = {kind: 'unknown', why: 'no-model'};
	expect(plain({fable: held(WEEK_RESET)}).room).toStrictEqual(differs);
	expect(
		plain({
			fable: {state: 'unset_var', var: 'LAB_URL'},
			opus: {quotas: [], quotas_read_at: undefined},
		}).room,
	).toStrictEqual(differs);
	expect(
		plain({
			fable: held(WEEK_RESET),
			opus: held(SESSION_RESET),
			haiku: held(SESSION_RESET),
		}).room,
	).toStrictEqual({kind: 'limited', until: WEEK_RESET * 1000});
});

test('a profile that names no model has the windows that cover every agent it may be', () => {
	const windows = (command: string): Array<[string, number]> =>
		profileRooms(configOf({tried: {command}}), read())
			.find(({profile}) => profile === 'tried')!
			.quotas.map(({name, used}) => [name, used]);
	expect(windows('claude')).toStrictEqual([
		['Current session', 0.1],
		['Current week (all models)', 0.5],
	]);
	expect(windows('agy')).toStrictEqual([
		['Gemini Models', 0.07],
		['Gemini Models', 0.07],
	]);
});

test('with no reading every profile is unknown, and says why', () => {
	for (const outcome of [
		{kind: 'off'},
		{kind: 'not-installed'},
		{kind: 'unreadable', reason: 'exited 1'},
	] as const)
		expect(matched({command: 'claude', model: 'opus'}, outcome)).toStrictEqual(
			unknown(outcome.kind),
		);
});

test('an agent brigade started has the room of the account it runs on, not of the own login', () => {
	const given: Parameters<typeof agentsJson> = [
		{
			opus: {
				state: 'limited',
				limit: {
					since: READ_AT,
					message: 'quota reached',
					until: SESSION_RESET,
				},
			},
		},
		{opus: [secondClaudeAccount]},
	];
	const agent = rosterAgents(...given).find(({name}) => name === 'opus')!;
	const room = (account: string) =>
		profileRoom(
			rosterProfile('opus', {
				brigade: 'brigade',
				agent,
				effort: null,
				account,
				settings: {env: {}, args: {}, extraArgs: []},
			}),
			read(...given),
		);
	expect(room('claude')).toMatchObject({
		account: 'claude',
		room: {kind: 'limited'},
	});
	expect(room('claude-2')).toMatchObject({
		account: 'claude-2',
		room: {kind: 'low'},
	});
});
