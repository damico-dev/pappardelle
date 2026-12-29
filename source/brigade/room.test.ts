import {expect, test} from 'bun:test';
import {
	AGENTS,
	agentsReport as agentsJson,
	capacityReport as capacityJson,
	READ_AT,
	secondClaudeAccount,
	SESSION_RESET,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import type {AgentProfileConfig, PappardelleConfig} from '../config.ts';
import type {CapacityReading} from './port.ts';
import {profileRooms, type Room} from './room.ts';
import {agentsReport, capacityReport} from './schema.ts';

const EXPERIMENT = {CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1'};

const PROFILES: Record<string, AgentProfileConfig> = {
	claude: {command: 'claude', model: 'claude-opus-5-6', env: EXPERIMENT},
	'claude-opus:high': {command: 'claude', model: 'opus', class: 'standard'},
	'claude-fable:high': {command: 'claude', model: 'fable', class: 'deep'},
	'codex-sol:high': {command: 'codex', model: 'gpt-6.2-sol'},
	'antigravity-neon:high': {command: 'agy', model: 'gemini-4-neon-high'},
	'claude-local:high': {
		command: 'claude-local',
		is_claude: true,
		brigade_agent: 'claude-local',
	},
};

function reading(
	over?: Parameters<typeof capacityJson>[0],
	agents = AGENTS,
): CapacityReading {
	return {
		accounts: capacityReport.parse(capacityJson(over)).accounts,
		agents: agentsReport.parse(agentsJson(agents)).agents,
		refreshFailures: [],
	};
}

const configOf = (
	agent_profiles: Record<string, AgentProfileConfig>,
): PappardelleConfig => ({version: 1, profiles: {}, agent_profiles});

function rooms(
	over?: Parameters<typeof capacityJson>[0],
	profiles = PROFILES,
): Record<string, Room> {
	return Object.fromEntries(
		profileRooms(configOf(profiles), {
			kind: 'read',
			reading: reading(over),
		}).map(({profile, room}) => [profile, room]),
	);
}

/** The room and account of one profile. */
function roomOf(
	definition: AgentProfileConfig,
	read = reading(),
): {account: string | null; model: string | null; room: Room} {
	const {account, model, room} = profileRooms(
		configOf({claude: {command: 'claude'}, tried: definition}),
		{kind: 'read', reading: read},
	).find(({profile}) => profile === 'tried')!;
	return {account, model, room};
}

const FREE: Room = {kind: 'free'};
const quota = (name: string, used: number, resets_at?: number) => ({
	name,
	used,
	...(resets_at === undefined ? {} : {resets_at}),
});

test('each profile is matched to its account and model, with the windows that cover it', () => {
	const found = profileRooms(configOf(PROFILES), {
		kind: 'read',
		reading: reading(),
	});
	expect(
		found.map(({profile, agentClass, account, model, room, quotas}) => [
			profile,
			agentClass,
			account,
			model,
			room.kind,
			quotas.map(({windowMinutes}) => windowMinutes),
		]),
	).toStrictEqual([
		['claude', null, 'claude', 'opus', 'free', [300, 10_080]],
		['claude-opus:high', 'standard', 'claude', 'opus', 'free', [300, 10_080]],
		[
			'claude-fable:high',
			'deep',
			'claude',
			'fable',
			'free',
			[300, 10_080, 10_080],
		],
		['codex-sol:high', null, 'codex', 'gpt-6.2-sol', 'free', [300, 10_080]],
		[
			'antigravity-neon:high',
			null,
			'agy',
			'gemini-4-neon',
			'free',
			[10_080, 300],
		],
		['claude-local:high', null, 'local', 'local', 'free', []],
	]);
	expect(found[0]!.quotasReadAt).toBe(READ_AT * 1000);
});

test("a model's own window makes only its profiles low", () => {
	expect(
		rooms({
			claude: {
				quotas: [
					quota('Current week (all models)', 0.5, WEEK_RESET),
					{
						...quota('Current week (Fable)', 0.8, WEEK_RESET),
						models: ['fable'],
					},
				],
			},
		}),
	).toMatchObject({
		'claude-opus:high': FREE,
		'claude-fable:high': {kind: 'low'},
	});
});

test('a used-up window limits its profiles until the last one resets', () => {
	expect(
		rooms({
			claude: {
				quotas: [
					quota('Current session', 1, SESSION_RESET),
					quota('Current week (all models)', 1, WEEK_RESET),
				],
			},
		}),
	).toMatchObject({
		claude: {kind: 'limited', until: WEEK_RESET * 1000},
		'codex-sol:high': FREE,
	});
});

test('a limit on one model limits only that model', () => {
	const limit = {
		model: 'gemini-4-neon',
		since: READ_AT,
		message: 'quota reached',
		until: SESSION_RESET,
	};
	expect(
		rooms(
			{agy: {agents: [{name: 'neon', state: 'limited', limit}]}},
			{
				...PROFILES,
				'antigravity-helium:high': {
					command: 'agy',
					model: 'gemini-helium-high',
				},
			},
		),
	).toMatchObject({
		'antigravity-neon:high': {kind: 'limited', until: SESSION_RESET * 1000},
		'antigravity-helium:high': FREE,
	});
});

test('a limit with no reset time, or one being probed, has no end', () => {
	for (const lifts of [{retry_at: SESSION_RESET}, {probe: 'sol-000001'}])
		expect(
			rooms({
				codex: {
					state: 'limited',
					limit: {since: READ_AT, message: 'out of credits', ...lifts},
				},
			})['codex-sol:high'],
		).toStrictEqual({kind: 'limited', until: null});
});

test('a used-up window with no reset time is only low once brigade tries it again', () => {
	expect(
		rooms({codex: {quotas: [quota('ordinary usage', 1)]}})['codex-sol:high'],
	).toStrictEqual({kind: 'low'});
});

test('an account with nothing read is unknown, never free', () => {
	expect(
		rooms({
			claude: {quotas: [], quotas_read_at: undefined},
			codex: {quotas: []},
			local: {serving: []},
		}),
	).toMatchObject({
		claude: {kind: 'unknown', why: 'not-read'},
		'codex-sol:high': {kind: 'unknown', why: 'no-window'},
		'claude-local:high': {kind: 'unknown', why: 'not-read'},
	});
});

test('a model brigade has no agent for keeps the windows of its whole account', () => {
	expect(roomOf({command: 'claude', model: 'haiku'})).toStrictEqual({
		account: 'claude',
		model: 'haiku',
		room: FREE,
	});
	expect(
		roomOf({command: 'agy', model: 'some-other-model'}).room,
	).toStrictEqual({kind: 'unknown', why: 'no-window'});
});

test("a model no brigade agent runs is matched by agy's own name for it", () => {
	const named = (models: string[]) =>
		reading({
			agy: {quotas: [{...quota('Other models', 0.9, WEEK_RESET), models}]},
		});
	const roomFor = (model: string, models: string[]) =>
		roomOf({command: 'agy', model}, named(models)).room;
	expect(roomFor('claude-opus-5-5-high', ['claude-opus-5.5'])).toStrictEqual({
		kind: 'low',
	});
	expect(roomFor('gemini-4-hydrogen-low', ['gemini-hydrogen'])).toStrictEqual({
		kind: 'low',
	});
	expect(roomFor('claude-opus-5-6-high', ['claude-opus-5.5'])).toStrictEqual({
		kind: 'unknown',
		why: 'no-window',
	});
});

test('a wrapper is matched by its name, not by being Claude Code', () => {
	expect(roomOf({command: 'claude-local', is_claude: true}).room).toStrictEqual(
		{kind: 'unknown', why: 'no-match'},
	);
	expect(
		roomOf({
			command: 'env FOO=1 /usr/bin/claude',
			is_claude: true,
			model: 'opus[1m]',
		}),
	).toMatchObject({account: 'claude', model: 'opus'});
});

test('a profile that moves to another login or server is matched only by brigade_agent', () => {
	const moved: AgentProfileConfig[] = [
		{command: 'claude', env: {ANTHROPIC_BASE_URL: 'http://localhost:1'}},
		{command: 'CLAUDE_CONFIG_DIR=~/.claude-2 claude'},
		{command: 'codex', env: {CODEX_HOME: '/codex-2'}},
		{command: 'codex', args: '-c model_provider=local'},
	];
	for (const definition of moved) {
		expect(roomOf(definition)).toStrictEqual({
			account: null,
			model: null,
			room: {kind: 'unknown', why: 'other-account'},
		});
		expect(roomOf({...definition, brigade_agent: 'claude-local'}).account).toBe(
			'local',
		);
	}
});

test("a second login of the user's leaves a plain command on brigade's own account", () => {
	const twoLogins = reading(undefined, [
		...AGENTS,
		{name: 'opus-2', free: true, routes: [secondClaudeAccount]},
	]);
	expect(roomOf({command: 'claude', model: 'opus'}, twoLogins).account).toBe(
		'claude',
	);
});

test('a command is never matched to an account that is another login', () => {
	const {accounts, refreshFailures} = reading();
	const onlyRoute = (account: string) => ({
		accounts: accounts.map(each =>
			each.name === 'claude' ? {...each, name: account} : each,
		),
		agents: [
			{
				name: 'opus',
				bestFor: null,
				free: true,
				routes: [{account, harness: 'claude', model: 'opus', builtIn: false}],
			},
		],
		refreshFailures,
	});
	const plain = {command: 'claude', model: 'opus'};
	expect(roomOf(plain, onlyRoute('claude-work')).room).toStrictEqual({
		kind: 'unknown',
		why: 'no-match',
	});
	// The user's own entry for brigade's claude account.
	expect(roomOf(plain, onlyRoute('claude')).account).toBe('claude');
});

test('a profile that names no model is free or limited only when every model is', () => {
	const fableUsedUp = {
		...quota('Current week (Fable)', 1, WEEK_RESET),
		models: ['fable'],
	};
	const week = quota('Current week (all models)', 0.5, WEEK_RESET);
	const unnamed = (quotas: unknown[]) =>
		roomOf({command: 'claude'}, reading({claude: {quotas}})).room;
	expect(unnamed([week])).toStrictEqual(FREE);
	expect(unnamed([week, fableUsedUp])).toStrictEqual({
		kind: 'unknown',
		why: 'no-model',
	});
	expect(unnamed([{...week, used: 1}, fableUsedUp])).toStrictEqual({
		kind: 'limited',
		until: WEEK_RESET * 1000,
	});
	expect(roomOf({command: 'agy'}).room).toStrictEqual(FREE);

	const limitOn = (model: string, until: number) => ({
		name: model,
		state: 'limited',
		limit: {model, since: READ_AT, message: 'slow down', until},
	});
	const everyModel = {
		state: 'every_model_limited',
		agents: [
			limitOn('gemini-4-neon', SESSION_RESET),
			limitOn('gemini-helium', WEEK_RESET),
		],
	};
	expect(
		roomOf({command: 'agy'}, reading({agy: everyModel})).room,
	).toStrictEqual({kind: 'limited', until: WEEK_RESET * 1000});
});

test('a brigade_agent brigade does not have is named as the reason', () => {
	expect(roomOf({command: 'claude', brigade_agent: 'opsu'}).room).toStrictEqual(
		{kind: 'unknown', why: 'no-agent'},
	);
});

test('a moved profile whose brigade_agent runs on two logins is ambiguous', () => {
	const opus = AGENTS.find(({name}) => name === 'opus')!;
	const twoLogins = reading(undefined, [
		{
			...opus,
			routes: [...(opus['routes'] as unknown[]), secondClaudeAccount],
		},
	]);
	expect(
		roomOf(
			{
				command: 'claude',
				env: {CLAUDE_CONFIG_DIR: '/claude-2'},
				brigade_agent: 'opus',
			},
			twoLogins,
		).room,
	).toStrictEqual({kind: 'unknown', why: 'ambiguous'});
});

test("a model given as a flag counts as the profile's", () => {
	for (const [definition, model] of [
		[{command: 'claude', args: '--model fable'}, 'fable'],
		[{command: "claude --model='claude-fable-5-2'"}, 'fable'],
		[{command: 'codex', args: '-m gpt-6.2-sol'}, 'gpt-6.2-sol'],
	] as const)
		expect(roomOf(definition).model).toBe(model);
});

test('with no reading every profile is unknown, and says why', () => {
	for (const outcome of [
		{kind: 'off'},
		{kind: 'not-installed'},
		{kind: 'unreadable', reason: 'exited 1'},
	] as const)
		expect(
			profileRooms(configOf(PROFILES), outcome).map(({room}) => room),
		).toStrictEqual(
			Object.keys(PROFILES).map(() => ({kind: 'unknown', why: outcome.kind})),
		);
});
