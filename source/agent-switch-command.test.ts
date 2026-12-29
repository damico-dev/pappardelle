// Asking for an agent switch and taking its handoff up, over the real stores.
// integration-tests/agent-switch-check.ts carries whole switches out.

import {mkdirSync, rmSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {handoffFacts, told} from '../test/helpers/handoff-facts.ts';
import {fixedConfig} from '../test/helpers/memory-config-source.ts';
import {reportOf} from '../test/helpers/relay-screens.ts';
import {rosterConfig} from '../test/helpers/roster.ts';
import {recordAgentSessions, testState} from '../test/helpers/state.ts';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {
	acceptHandoff,
	carryOutSwitch,
	oldAgent,
	readHandoff,
	requestSwitch,
	type SwitchCommandDeps,
	type SwitchRequest,
} from './agent-switch-command.ts';
import type {AgentState} from './agent-state.ts';
import type {TerminalBackend} from './backend-port.ts';
import {bareAgentProfile, type PappardelleConfig} from './config.ts';
import {processStarted} from './process-tree.ts';
import {NO_BRIGADE} from '../test/helpers/launch-brigade.ts';
import {configLaunchDefinitions} from './launch-definitions.ts';
import {cliHome, saveHandoff} from './handoff-facts.ts';
import {worktreePathFor} from './space-identity.ts';
import {stateDbPath} from './state-db.ts';

// The test run's stand-ins for claude and codex are found on PATH, and nothing
// here runs them.
const config = {
	agent_profile: 'opus',
	agent_profiles: {
		opus: {command: 'claude'},
		sol: {command: 'codex'},
		gone: {command: 'no-such-dir/codex'},
		aider: {command: 'aider'},
	},
	profiles: {},
} as unknown as PappardelleConfig;

async function space({
	state: agentState = 'idle' as AgentState,
	spaces = ['STA-1', 'STA-2'],
	isPartnerAgent = false,
	on = config,
} = {}) {
	const home = tempDir('switch-');
	const now = () => new Date('2026-01-01T10:00:00.000Z');
	const state = await testState({spaces, home, clock: now});
	const {daos} = state;
	for (const key of spaces)
		mkdirSync(worktreePathFor(home, state.repo, key), {recursive: true});
	const started: string[] = [];
	const repository = fixedConfig(on);
	const deps: SwitchCommandDeps = {
		repo: state.repo,
		mainRoot: home,
		daos: Object.assign(Object.create(daos) as typeof daos, {
			dbPath: stateDbPath(state.stateDir),
		}),
		config: repository,
		definitions: configLaunchDefinitions(repository, daos.spaceState),
		brigade: NO_BRIGADE,
		tracker: {name: 'beads', buildIssueUrl: () => ''},
		backend: async () =>
			({name: 'tmux', runtime: {endAgent: true}}) as unknown as TerminalBackend,
		isPartnerAgent: async () => isPartnerAgent,
		readState: async key => ({
			kind: 'report',
			report: reportOf(key, '', agentState),
		}),
		withLimit: async report => report,
		spawnRunner(id) {
			started.push(id);
			return null;
		},
		removeTimer: async () => unreachable('no timer is removed'),
		stateRoot: path.join(home, 'repos'),
		now,
	};
	const ask = async (request: Partial<SwitchRequest> = {}) =>
		requestSwitch(
			{
				key: 'STA-1',
				agentProfile: 'sol',
				interrupt: false,
				note: null,
				caller: {kind: 'space', key: 'main'},
				reopen: false,
				...request,
			},
			deps,
		);
	return {state, daos, deps, ask, started};
}

test('text left unsent in the input box is handed over whatever the agent is doing', () => {
	const read = (state: AgentState, composer: string | null) =>
		oldAgent({
			kind: 'report',
			report: {...reportOf('STA-1', '', state), composer},
		}).draft;
	for (const state of ['draft', 'usage_limit', 'working'] as const)
		expect(read(state, 'and the roof')).toBe('and the roof');
	expect(read('usage_limit', '')).toBeNull();
	expect(read('question', null)).toBeNull();
});

test('an agent whose last turn failed hands the error over, unless its limit was behind it', () => {
	const stopped = (patch: Partial<ReturnType<typeof reportOf>>) =>
		oldAgent({
			kind: 'report',
			report: {
				...reportOf('STA-1', '', 'idle'),
				failure: {error: 'server_error', message: 'API Error: 529', at: 1},
				...patch,
			},
		}).stopped;
	expect(stopped({})).toEqual({kind: 'failed', error: 'API Error: 529'});
	expect(
		stopped({
			state: 'usage_limit',
			usageLimit: {resetText: '', resetAt: null, passed: false},
		}),
	).toEqual({kind: 'usage-limit', resetsAt: null});
});

test('a permission prompt read only from the screen is handed over with its command', () => {
	const {stopped} = oldAgent({
		kind: 'report',
		report: {
			...reportOf('STA-1', '', 'permission'),
			prompt: {
				kind: 'approval',
				source: {kind: 'screen', because: 'no daemon'},
				tool: 'Bash',
				subagent: null,
				description: '',
				action: {
					kind: 'command',
					command: 'rm -rf dist',
					cwd: null,
					joined: null,
				},
			},
		},
	});
	expect(stopped).toMatchObject({
		kind: 'permission',
		request: expect.stringContaining('rm -rf dist'),
	});
});

test('a refused switch says why and starts nothing', async () => {
	const {ask, started, daos} = await space({state: 'working'});
	for (const [request, reason] of [
		[{}, 'in the middle of a turn'],
		[{agentProfile: 'opus'}, 'already runs on opus'],
		[{agentProfile: 'nope'}, 'nope'],
		[{agentProfile: 'aider'}, 'neither Claude, Codex nor agy'],
		[{agentProfile: 'gone'}, 'not installed'],
		[{key: 'main'}, 'keeps its configured agent profile'],
		[{key: 'STA-9'}, 'not open'],
		[{caller: {kind: 'space', key: 'STA-2'}}, 'only the chef'],
	] as const)
		expect(await ask(request)).toMatchObject({
			kind: 'refused',
			reason: expect.stringContaining(reason),
		});
	expect(started).toEqual([]);
	expect(daos.agentSwitches.list('STA-1')).toEqual([]);

	const partner = await space({isPartnerAgent: true});
	expect(await partner.ask()).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining('partner agent'),
	});
});

test('a working agent is interrupted only when that is asked for, and one switch runs at a time', async () => {
	const {ask, started, daos} = await space({state: 'working'});
	const requested = await ask({interrupt: true});
	expect(requested).toEqual({kind: 'started', id: started[0]!});
	expect(daos.agentSwitches.get(started[0]!)).toMatchObject({
		from: {agentProfile: 'opus', cli: 'claude'},
		to: {agentProfile: 'sol', cli: 'codex'},
		requestedBy: 'main',
	});
	expect(await ask({interrupt: true})).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining('already being switched'),
	});
	expect(started).toHaveLength(1);
});

test('a space opened again launches as usual where there is nothing to hand over', async () => {
	const {ask, daos} = await space({state: 'no_session', spaces: []});
	expect(await ask({reopen: true})).toEqual({kind: 'no-handoff', reason: null});

	await daos.spaceState.write('STA-1', {
		agentProfile: {name: 'opus', isClaude: true},
	});
	expect(await ask({reopen: true, agentProfile: 'opus'})).toEqual({
		kind: 'no-handoff',
		reason: null,
	});
	expect(await ask({reopen: true})).toMatchObject({kind: 'no-handoff'});
});

test('a space whose agent profile is gone is switched by the CLI its conversation is in', async () => {
	const {ask, daos, deps, started} = await space();
	await daos.spaceState.write('STA-1', {
		agentProfile: {name: 'renamed', isClaude: false},
	});
	expect(await ask({agentProfile: 'opus'})).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining('no longer defined'),
	});

	const sessionId = '019b0000-0000-7000-8000-000000000001';
	const {dir} = cliHome('codex', bareAgentProfile('codex', 'codex'), '/');
	const sessions = path.join(dir, 'sessions', '2026', '01', '01');
	mkdirSync(sessions, {recursive: true});
	const transcript = path.join(
		sessions,
		`rollout-2026-01-01T10-00-00-${sessionId}.jsonl`,
	);
	writeFileSync(transcript, '{}\n');
	teardown(() => rmSync(transcript));
	recordAgentSessions(deps.daos.dbPath, 'repo', 'STA-1', {
		renamed: {sessionId, pid: 1, started: 'then'},
	});
	expect(await ask({agentProfile: 'opus'})).toMatchObject({kind: 'started'});
	expect(daos.agentSwitches.get(started[0]!)?.from).toEqual({
		agentProfile: 'renamed',
		cli: 'codex',
		sessionId,
	});
});

test('a switch hands over the conversation a roster agent shares with the profile it is in place of', async () => {
	const {ask, daos, deps, started} = await space({
		on: await rosterConfig(
			'profiles: {}\nagent_profiles: {mine: {command: claude, model: opus}, plain: {command: codex}}',
		),
	});
	const sessionId = 'c0ffee00-0000-4000-8000-000000000001';
	recordAgentSessions(deps.daos.dbPath, 'repo', 'STA-1', {
		mine: {sessionId, pid: 1, started: 'then'},
	});
	await daos.spaceState.write('STA-1', {
		agentProfile: {
			name: 'opus',
			isClaude: true,
			roster: {account: 'claude', from: 'mine', sharesAccount: true},
		},
	});
	for (const agentProfile of ['opus', 'mine'])
		expect(await ask({agentProfile})).toStrictEqual({
			kind: 'refused',
			reason: "STA-1 already runs on opus, brigade's agent for mine",
		});
	expect(await ask({agentProfile: 'plain'})).toMatchObject({kind: 'started'});
	expect(daos.agentSwitches.get(started[0]!)?.from).toMatchObject({
		agentProfile: 'opus',
		sessionId,
	});
});

test('a switch to an agent brigade may refuse to start leaves the old one running', async () => {
	const {ask, daos, deps, started} = await space({
		on: await rosterConfig(
			'profiles: {}\nagent_profiles: {plain: {command: codex}}',
			undefined,
			process.execPath,
		),
	});
	await daos.spaceState.write('STA-1', {
		agentProfile: {name: 'plain', isClaude: false},
	});
	deps.brigade = {
		...deps.brigade,
		read: async () => ({
			outcome: {kind: 'unreadable', reason: 'bad roster'},
			open: 'unknown',
		}),
	};
	expect(await ask({agentProfile: 'opus'})).toStrictEqual({
		kind: 'refused',
		reason: "opus can't start: bad roster",
	});
	expect(started).toStrictEqual([]);
});

test('a switch whose process does not start is over at once', async () => {
	const {deps, daos, ask} = await space();
	deps.spawnRunner = () => 'no such file';
	expect(await ask()).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining('no such file'),
	});
	expect(await daos.agentSwitches.underWay('STA-1')).toBeNull();
	expect(daos.agentSwitches.list('STA-1').at(-1)?.outcome).toMatchObject({
		kind: 'nothing-changed',
	});
});

test('a handoff is taken up only once every page was read', async () => {
	const {ask, deps, daos, started} = await space();
	const takeUp = {task: 'ship it', nextStep: 'run the tests', decisions: []};
	expect(await acceptHandoff('STA-1', takeUp, deps)).toMatchObject({
		kind: 'refused',
	});
	await ask();
	const id = started[0]!;
	await daos.agentSwitches.update(id, {phase: 'awaiting'});
	expect(await acceptHandoff('STA-1', takeUp, deps)).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining("can't be read"),
	});
	await saveHandoff(
		path.join(deps.stateRoot!, 'repo', 'handoffs', 'STA-1', id),
		{
			facts: handoffFacts(
				Array.from({length: 40}, (_, index) =>
					told(`message ${index} ${'word '.repeat(200)}`),
				),
			),
			patch: '',
			skill: null,
		},
	);
	await daos.agentSwitches.update(id, {
		phase: 'awaiting',
		runner: {
			pid: process.pid,
			started: (await processStarted(process.pid))!,
		},
	});
	const first = await readHandoff('STA-1', {part: 'handoff', page: 1}, deps);
	expect(first).toMatchObject({
		kind: 'ok',
		text: expect.stringContaining('Read page 2 next'),
	});
	expect(await acceptHandoff('STA-1', takeUp, deps)).toMatchObject({
		kind: 'refused',
		reason: expect.stringContaining('Not read yet: page 2'),
	});
	for (let page = 2; ; page++) {
		const read = await readHandoff('STA-1', {part: 'handoff', page}, deps);
		if (read.kind === 'refused') break;
	}

	expect(await acceptHandoff('STA-1', takeUp, deps)).toMatchObject({
		kind: 'ok',
	});
	expect(daos.agentSwitches.get(id)).toMatchObject({takeUp, outcome: null});
	// Its runner died meanwhile, so nothing else would settle it.
	await daos.agentSwitches.update(id, {
		runner: {pid: process.pid, started: 'another process with this pid'},
	});
	expect(await acceptHandoff('STA-1', takeUp, deps)).toMatchObject({
		kind: 'ok',
	});
	// A new process settles it, as the one that died would have.
	expect(started).toEqual([id, id]);
	const removed: string[] = [];
	deps.removeTimer = async job => {
		removed.push(job.id);
	};
	await daos.schedules.save({
		kind: 'after_limit',
		id: 'limit',
		key: 'STA-1',
		message: 'continue',
		at: '2026-01-01T12:00:00.000Z',
		arm: 0,
	});
	await carryOutSwitch(id, deps);
	expect(daos.agentSwitches.get(id)?.outcome).toEqual({kind: 'taken-up'});
	expect(removed).toEqual(['limit']);
	expect(daos.schedules.list()).toEqual([]);
	expect(await acceptHandoff('STA-2', takeUp, deps)).toMatchObject({
		kind: 'refused',
	});
});
