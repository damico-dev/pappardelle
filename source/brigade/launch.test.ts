import {expect, test} from 'bun:test';
import {
	READ_AT,
	secondClaudeAccount,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {memoryConfigSource} from '../../test/helpers/memory-config-source.ts';
import {
	answeringBrigade,
	brigadeAgents,
	rosterAgents,
	rosterConfig,
} from '../../test/helpers/roster.ts';
import {until} from '../../test/helpers/wait.ts';
import {getNamedAgentProfile, recordedAgentProfile} from '../config.ts';
import {openConfig} from '../config-repository.ts';
import {conversationNames, latestSession} from '../shared-conversation.ts';
import {
	followRoster,
	readNeededRoster,
	startOnRoster,
	type LaunchBrigade,
	type StoredConversations,
} from './launch.ts';
import type {BrigadeOutcome, CapacityReading} from './port.ts';
import type {RosterProfile, RosterRecord} from './roster-profile.ts';

const PROFILES = `profiles: {}
agent_profiles:
  mine: {command: claude, model: opus}
  local: {command: claude-local, is_claude: true}
`;

/** What a space's stores hold, by agent profile. */
function stored(
	launches: Record<string, RosterRecord> = {},
	sessions: Record<string, string> = {},
): StoredConversations {
	const records = new Map(Object.entries(launches));
	return {
		rosterLaunch: name => records.get(name),
		sessionId: name =>
			latestSession(
				conversationNames(name, records),
				new Map(
					Object.entries(sessions).map(([on, sessionId]) => [
						on,
						{sessionId, pid: null, started: null},
					]),
				),
			),
	};
}

const spent = {
	state: 'limited',
	limit: {since: READ_AT, message: 'quota reached', until: WEEK_RESET},
};
const TWO: Required<Parameters<typeof rosterAgents>> = [
	{},
	{opus: [secondClaudeAccount]},
];

async function start(
	name: string,
	{
		stores = stored(),
		brigade = answeringBrigade() as LaunchBrigade,
		agents = rosterAgents(),
		recorded = undefined as RosterRecord | undefined,
	} = {},
) {
	const config = await rosterConfig(PROFILES, agents);
	const profile = recorded
		? recordedAgentProfile(config, {name, roster: recorded})!
		: getNamedAgentProfile(config, name);
	return startOnRoster(profile as RosterProfile, stores, brigade);
}

const failing = (
	outcome: BrigadeOutcome<CapacityReading>,
	open: 'yes' | 'no' | 'unknown' = 'unknown',
): LaunchBrigade => ({
	...answeringBrigade(),
	read: async () => ({outcome, open}),
});
const broken = failing({kind: 'unreadable', reason: 'bad roster'});

test('a new space starts on the first account with room', async () => {
	const twoAccounts = rosterAgents(...TWO);
	const on = async (first: Record<string, unknown>) =>
		start('opus:high', {
			agents: twoAccounts,
			brigade: answeringBrigade(brigadeAgents({opus: first}, TWO[1])),
		});
	expect(await on({})).toMatchObject({
		record: {account: 'claude', from: null, sharesAccount: false},
		warnings: [],
	});
	expect(await on(spent)).toMatchObject({record: {account: 'claude-2'}});
});

test('brigade is asked for fresh quotas only when an account has to be chosen on old ones', async () => {
	const old = {quotas_read_at: READ_AT - 24 * 3600};
	const stale = brigadeAgents({opus: old, sol: old}, TWO[1]);
	const fresh = brigadeAgents({opus: spent}, TWO[1]);
	const agents = rosterAgents(...TWO);

	const brigade = answeringBrigade(stale, fresh);
	expect(await start('opus', {agents, brigade})).toMatchObject({
		record: {account: 'claude-2'},
	});
	expect(brigade.refreshes).toBe(1);

	const single = answeringBrigade(stale, fresh);
	await start('sol', {agents, brigade: single});
	expect(single.refreshes).toBe(0);

	const pinned = answeringBrigade(stale, fresh);
	const record = {account: 'claude', from: null, sharesAccount: false};
	await start('opus', {
		agents,
		brigade: pinned,
		recorded: record,
		stores: stored({opus: record}),
	});
	expect(pinned.refreshes).toBe(0);
});

test('a space stays on the account its conversation is on, whatever its room', async () => {
	const record = {account: 'claude', from: null, sharesAccount: false};
	expect(
		await start('opus', {
			agents: rosterAgents(...TWO),
			brigade: answeringBrigade(brigadeAgents({opus: spent}, TWO[1])),
			recorded: record,
			stores: stored({opus: record}, {opus: 'session'}),
		}),
	).toMatchObject({record, sessionId: 'session'});
});

test("an account that left the roster is replaced, and the conversation isn't resumed on another", async () => {
	const record = {account: 'claude-9', from: null, sharesAccount: false};
	expect(
		await start('opus', {
			recorded: record,
			stores: stored({opus: record}, {opus: 'session'}),
		}),
	).toMatchObject({
		record: {account: 'claude'},
		sessionId: undefined,
		warnings: [expect.stringContaining('claude-9')],
	});
});

test('the conversation of an old profile goes on under its roster agent, on the account it ran on', async () => {
	expect(
		await start('mine', {stores: stored({}, {mine: 'old'})}),
	).toMatchObject({
		profile: {name: 'opus'},
		record: {account: 'claude', from: 'mine', sharesAccount: true},
		sessionId: 'old',
	});
	// The account comes from the match, not from the harness's name.
	expect(
		await start('local', {stores: stored({}, {local: 'old'})}),
	).toMatchObject({
		profile: {name: 'claude-local'},
		record: {account: 'local', from: 'local', sharesAccount: true},
		sessionId: 'old',
	});
});

test("a space from before brigade goes on with its conversation when its profile's name is now the roster's alone", async () => {
	// The other account has more room, and none of the conversation.
	expect(
		await start('opus', {
			stores: stored({}, {opus: 'session'}),
			agents: rosterAgents(...TWO),
			brigade: answeringBrigade(brigadeAgents({opus: spent}, TWO[1])),
		}),
	).toMatchObject({
		record: {account: 'claude', from: null},
		sessionId: 'session',
	});
});

test('without brigade a translated profile launches as it did before, with the conversation they share', async () => {
	const record = {account: 'claude', from: 'mine', sharesAccount: true};
	const started = await start('opus', {
		recorded: record,
		brigade: broken,
		stores: stored({opus: record}, {opus: 'later'}),
	});
	expect(started).toMatchObject({
		kind: 'start',
		profile: {name: 'opus', command: 'claude', model: 'opus'},
		record,
		sessionId: 'later',
		warnings: [expect.stringContaining('bad roster')],
	});
	expect(started).not.toHaveProperty('profile.roster');
});

test("without brigade a conversation on another account isn't started on the old profile's", async () => {
	const record = {account: 'claude-2', from: 'mine', sharesAccount: false};
	const started = await start('opus', {
		agents: rosterAgents(...TWO),
		recorded: record,
		brigade: broken,
		stores: stored({opus: record}, {opus: 'session'}),
	});
	expect(started).toMatchObject({
		kind: 'start',
		profile: {roster: {account: 'claude-2'}},
		sessionId: 'session',
	});
});

test('a roster agent picked by name launches on the kept roster when brigade answers late or badly', async () => {
	const late = failing({
		kind: 'unreadable',
		reason: 'timed out',
		timedOut: true,
	});
	// Whatever else is slow, one that says it has no open can't launch.
	expect(
		await start('mine', {
			brigade: failing(
				{kind: 'unreadable', reason: 'timed out', timedOut: true},
				'no',
			),
		}),
	).toMatchObject({
		kind: 'start',
		profile: {name: 'opus', command: 'claude'},
		warnings: [expect.stringContaining('no "open" command')],
	});
	for (const [brigade, warnings] of [
		[broken, [expect.stringContaining('bad roster')]],
		[late, []],
	] as const)
		expect(await start('opus:high', {brigade})).toMatchObject({
			kind: 'start',
			record: {account: 'claude'},
			warnings,
		});
	expect(
		await start('opus', {
			brigade: failing({kind: 'unreadable', reason: 'x'}, 'no'),
		}),
	).toMatchObject({
		kind: 'failed',
		reason: expect.stringContaining('no "open" command'),
	});
});

test('an agent brigade has no more launches as its old profile, or says so', async () => {
	const gone = answeringBrigade(
		brigadeAgents().filter(({name}) => name !== 'opus'),
	);
	expect(await start('mine', {brigade: gone})).toMatchObject({
		kind: 'start',
		profile: {name: 'opus', command: 'claude', model: 'opus'},
		warnings: [expect.stringContaining('has no agent "opus"')],
	});
	expect(await start('opus', {brigade: gone})).toStrictEqual({
		kind: 'failed',
		reason: `opus can't start: brigade's roster has no agent "opus"`,
	});
});

test('an effort brigade takes no more gives way to the default', async () => {
	const started = await start('opus:high', {
		brigade: answeringBrigade(brigadeAgents({opus: {efforts: ['low']}})),
	});
	expect(started).toMatchObject({
		profile: {roster: {effort: null}},
		warnings: [expect.stringContaining('takes no effort "high"')],
	});
	// A space stays with its conversation, whatever another account takes.
	const record = {account: 'claude', from: null, sharesAccount: false};
	expect(
		await start('opus:high', {
			agents: rosterAgents(...TWO),
			brigade: answeringBrigade(
				brigadeAgents({opus: {efforts: ['low']}}, TWO[1]),
			),
			recorded: record,
			stores: stored({'opus:high': record}, {'opus:high': 'session'}),
		}),
	).toMatchObject({
		profile: {roster: {effort: null}},
		record,
		sessionId: 'session',
	});
});

test('an account whose variable is unset is never opened, not even the one a space ran on', async () => {
	const unset = {state: 'unset_var', var: 'CLAUDE_TOKEN'};
	const both = {agents: rosterAgents(...TWO)};
	const brigade = answeringBrigade(brigadeAgents({opus: unset}, TWO[1]));
	expect(await start('opus', {...both, brigade})).toMatchObject({
		record: {account: 'claude-2'},
	});
	// There is one account to choose, so old quotas don't matter.
	expect(brigade.refreshes).toBe(0);
	const record = {account: 'claude', from: null, sharesAccount: false};
	expect(
		await start('opus', {
			...both,
			brigade,
			recorded: record,
			stores: stored({opus: record}, {opus: 'session'}),
		}),
	).toMatchObject({
		kind: 'failed',
		reason: expect.stringContaining('claude reads the variable CLAUDE_TOKEN'),
	});
	expect(
		await start('opus', {
			brigade: answeringBrigade(brigadeAgents({opus: unset})),
		}),
	).toMatchObject({
		kind: 'failed',
		reason: expect.stringContaining('variable'),
	});
});

const opened = async (
	roster: 'none' | 'kept' | 'no-open',
	{agentProfile = 'mine', agents = rosterAgents()} = {},
) => {
	const project = `version: 1\nbrigade: {enabled: true}\nagent_profile: ${agentProfile}\n${PROFILES}`;
	const files = {project, brigade: {kind: 'installed', path: '/b'}} as const;
	const kept = {kind: 'kept', agents: rosterAgents()} as const;
	const source = memoryConfigSource({
		...files,
		roster: roster === 'kept' ? {kind: 'kept', agents} : {kind: roster},
	});
	const config = await openConfig(source);
	config.watch();
	let answer = () => {};
	const reads = {count: 0};
	const read: LaunchBrigade['read'] = async () => {
		reads.count++;
		await new Promise<void>(resolve => {
			answer = resolve;
		});
		source.set({...files, roster: kept});
		return answeringBrigade().read();
	};

	return {
		config,
		source,
		files,
		reads,
		read,
		answer() {
			answer();
		},
	};
};

test('the TUI waits for the first roster, and later ones are read behind it', async () => {
	const first = await opened('none');
	let isReady = false;
	const ready = followRoster(first.config, () => {}, first).then(() => {
		isReady = true;
	});
	await Bun.sleep(0);
	expect(isReady).toBe(false);
	first.answer();
	await ready;
	expect(first.config.current().config?.roster?.agents).not.toBeNull();

	const later = await opened('kept');
	await followRoster(later.config, () => {}, later);
	expect(later.reads.count).toBe(1);
	later.answer();
});

test('a config that names an agent newer than the kept roster loads once brigade was read', async () => {
	const older = rosterAgents().filter(({name}) => name !== 'sol');
	const stale = await opened('kept', {agentProfile: 'sol:high', agents: older});
	expect(stale.config.current().load.kind).toBe('invalid');
	const read = readNeededRoster(stale.config, {brigade: stale});
	stale.answer();
	await read;
	expect(stale.config.current().load.kind).toBe('valid');
	// Nothing stands in the way now, so a launch reads no more than its own.
	await readNeededRoster(stale.config, {brigade: stale});
	expect(stale.reads.count).toBe(1);
	// Unless it is asked for an agent the kept roster doesn't have either.
	await readNeededRoster(stale.config, {brigade: stale, wanted: 'opus:low'});
	expect(stale.reads.count).toBe(1);
	const again = readNeededRoster(stale.config, {
		brigade: stale,
		wanted: 'newer',
	});
	stale.answer();
	await again;
	expect(stale.reads.count).toBe(2);
});

test('turning brigade on in a running TUI reads its roster', async () => {
	const later = await opened('none');
	later.source.set({project: `version: 1\n${PROFILES}`, roster: {kind: 'off'}});
	await later.config.refresh();
	await followRoster(later.config, () => {}, later);
	expect(later.reads.count).toBe(0);
	later.source.set({...later.files, roster: {kind: 'none'}});
	await later.config.refresh();
	expect(later.reads.count).toBe(1);
	later.answer();
	await until(() => later.config.current().roster.kind === 'kept');
});

test('a brigade without open is said once, and not when it was updated since', async () => {
	const said: string[] = [];
	const updated = await opened('no-open');
	const ready = followRoster(
		updated.config,
		message => said.push(message),
		updated,
	);
	updated.answer();
	await ready;
	expect(said).toStrictEqual([]);

	const old = await opened('no-open');
	const read: LaunchBrigade['read'] = async () => ({
		...(await answeringBrigade().read()),
		open: 'no',
	});
	await followRoster(old.config, message => said.push(message), {read});
	old.source.set({
		...old.files,
		project: `${old.files.project}# edited\n`,
		roster: {kind: 'no-open'},
	});
	await old.config.refresh();
	expect(said).toStrictEqual([expect.stringContaining('Update brigade')]);
});
