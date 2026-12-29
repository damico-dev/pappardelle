import {execFileSync} from 'node:child_process';
import {existsSync, readdirSync, readFileSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {startFakeCore} from '../test/helpers/fake-hc.ts';
import {testState, testTmuxSpaces, TEST_REPO} from '../test/helpers/state.ts';
import {setTestEnv, teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {
	EXISTING_ONLY,
	launchArgv,
	prepareAgentLaunch,
	prepareCompanionLaunch,
	resolveSpaceLaunch,
	spaceStartPolicies,
	storedLaunchOf,
	type AgentLaunchDeps,
	type AgentLaunchInputs,
	type StoredLaunch,
} from './agent-launch.ts';
import type {PreparedLaunch, SpaceRef, StartPolicy} from './backend-port.ts';
import {
	DEFAULT_RESOLVED_AGENT_PROFILE,
	getNamedAgentProfile,
	type ResolvedAgentProfile,
} from './config.ts';
import {
	answeringBrigade,
	brigadeAgents,
	rosterAgents,
	rosterConfig,
} from '../test/helpers/roster.ts';
import {testConfig} from '../test/helpers/config-fixtures.ts';
import {NO_BRIGADE} from '../test/helpers/launch-brigade.ts';
import {rosterOf} from './brigade/roster.ts';
import {CoreConnection} from './herdr/client.ts';
import {clearRecentErrors, getRecentErrors} from './logger.ts';
import {succeeded} from './herdr/failure.ts';
import {ensureHerdrAgentSession} from './herdr/sessions.ts';
import {NoTargetSpaceError, resolveTargetSpace} from './space-target.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {ensureAgentSession, type AsyncTmuxRunner} from './tmux.ts';
import {rejectionOf} from '../test/helpers/thrown.ts';
import {answering, tmuxRefused} from '../test/helpers/process-outcome.ts';

const SPACE: SpaceRef = {repo: 'r', key: 'K-1'};

const CODEX: ResolvedAgentProfile = {
	...DEFAULT_RESOLVED_AGENT_PROFILE,
	name: 'codex',
	command: 'codex',
	isClaude: false,
};

/** A core with no terminals that keeps the params of every run it is asked for. */
async function recordingCore() {
	const runs: Array<Record<string, unknown>> = [];
	const socket = path.join(tempDir('alc-'), 'core.sock');
	await startFakeCore(socket, (method, params) => {
		switch (method) {
			case 'terminal.get': {
				return {error: {kind: 'not_found', message: 'no such terminal'}};
			}

			case 'terminal.run': {
				runs.push(params);
				return {
					result: {
						address: `t${runs.length}`,
						name: params['name'],
						cwd: params['cwd'],
						state: 'live',
						labels: params['labels'],
					},
				};
			}

			default: {
				return {error: {kind: 'unknown_method', message: method}};
			}
		}
	});
	const core = new CoreConnection({
		socket,
		start: async () => succeeded(undefined),
	});
	teardown(() => {
		core.close();
	});
	return {runs, core};
}

function launchDeps(overrides: Partial<AgentLaunchDeps> = {}) {
	const recorded = new Map<string, unknown>();
	const deps: AgentLaunchDeps = {
		backend: 'herdr',
		mainRepoRoot: () => undefined,
		worktreePath: async () => null,
		stateDb: '/state.db',
		brigade: NO_BRIGADE,
		states: {
			async write(key, patch) {
				recorded.set(key, patch.agentProfile);
			},
		},
		...overrides,
	};
	return {deps, recorded};
}

function startAgent(
	profile: ResolvedAgentProfile,
	worktreePath: string,
	deps: AgentLaunchDeps,
): StartPolicy {
	return {
		kind: 'start',
		prepare: async () =>
			prepareAgentLaunch(
				SPACE,
				{worktreePath, skipPermissions: false, profile},
				deps,
			),
	};
}

function ranEnv(run: Record<string, unknown> | undefined) {
	return run?.['env'] as Record<string, string> | undefined;
}

test('a herdr agent is told the main checkout the launcher found', async () => {
	const {runs, core} = await recordingCore();
	const {deps} = launchDeps({mainRepoRoot: () => '/main'});

	expect(
		await ensureHerdrAgentSession(
			SPACE,
			startAgent(CODEX, tempDir('wt-'), deps),
			core,
		),
	).toEqual({kind: 'started'});

	expect(ranEnv(runs[0])?.['PAPPARDELLE_MAIN_REPO_ROOT']).toBe('/main');
});

test('a herdr agent pretrusts its worktree for agy', async () => {
	const settings = path.join(tempDir('agy-'), 'settings.json');
	setTestEnv('PAPPARDELLE_AGY_SETTINGS_PATH', settings);
	const {core} = await recordingCore();
	const {deps} = launchDeps();
	const worktree = tempDir('wt-');

	await ensureHerdrAgentSession(
		SPACE,
		startAgent({...CODEX, name: 'agy', command: 'agy'}, worktree, deps),
		core,
	);

	expect(JSON.parse(readFileSync(settings, 'utf8'))).toStrictEqual({
		trustedWorkspaces: [worktree],
	});
});

test("an agy agent's worktree is trusted in the home agy runs with", async () => {
	const {deps} = launchDeps();
	const profileHome = tempDir('agy-home-');
	const worktree = tempDir('wt-');
	for (const {profile, home} of [
		{profile: {command: 'agy', env: {HOME: profileHome}}, home: profileHome},
		{
			profile: {command: 'HOME=~/work agy', env: {HOME: profileHome}},
			home: path.join(profileHome, 'work'),
		},
		{
			profile: {command: 'HOME=$HOME/other agy', env: {HOME: profileHome}},
			home: path.join(profileHome, 'other'),
		},
		{
			profile: {command: 'agy', env: {HOME: '.agy-home'}},
			home: path.join(worktree, '.agy-home'),
		},
	]) {
		await prepareAgentLaunch(
			SPACE,
			{
				worktreePath: worktree,
				skipPermissions: false,
				profile: {...CODEX, name: 'agy', ...profile},
			},
			deps,
		);

		expect(
			JSON.parse(
				readFileSync(
					path.join(home, '.gemini/antigravity-cli/settings.json'),
					'utf8',
				),
			),
		).toStrictEqual({trustedWorkspaces: [worktree]});
	}
});

test("an agy home only the pane's shell can name is left untrusted, with nothing in the worktree", async () => {
	const {deps} = launchDeps();
	const worktree = tempDir('wt-');

	await prepareAgentLaunch(
		SPACE,
		{
			worktreePath: worktree,
			skipPermissions: false,
			profile: {...CODEX, name: 'agy', command: 'HOME=$AGY_ROOT/work agy'},
		},
		deps,
	);

	expect(readdirSync(worktree)).toStrictEqual([]);
});

// The agent's hook records session ids under the stored agent profile.
test('a herdr agent records the agent profile it starts with', async () => {
	const {core} = await recordingCore();
	const {deps, recorded} = launchDeps();

	await ensureHerdrAgentSession(
		SPACE,
		startAgent(CODEX, tempDir('wt-'), deps),
		core,
	);

	expect(recorded.get('K-1')).toStrictEqual({name: 'codex', isClaude: false});
});

test('a held-back space starts no herdr terminal', async () => {
	const {runs, core} = await recordingCore();

	expect(await ensureHerdrAgentSession(SPACE, EXISTING_ONLY, core)).toEqual({
		kind: 'held-back',
	});
	expect(runs).toStrictEqual([]);
});

/** A space that never ran an agent, opened under no parent and not marked. */
const NEVER_RAN: StoredLaunch = {
	profile: undefined,
	lastRun: {kind: 'none'},
	rosterLaunch: () => undefined,
	sessionId: () => undefined,
	stationChef: false,
	parent: null,
};

test('an invalid config holds a space back', () => {
	expect(
		resolveSpaceLaunch(
			'K-1',
			undefined,
			{kind: 'invalid', errors: [{path: [], message: 'bad'}]},
			NEVER_RAN,
		).kind,
	).toBe('held-back');
});

const SWITCHED_TO_PI = {
	kind: 'valid',
	config: testConfig({
		agent_profile: 'pi',
		agent_profiles: {
			pi: {command: 'pi'},
			codex: {command: 'codex', resume_args: 'resume {session_id}'},
		},
	}),
} as const;

function lastRan(lastRun: StoredLaunch['lastRun']): StoredLaunch {
	return {
		...NEVER_RAN,
		lastRun,
		sessionId: profile => ({codex: 'thread-9', pi: 'conversation-1'})[profile],
	};
}

test('a herdr agent relaunches on the agent profile its space last ran, with its conversation', async () => {
	const {runs, core} = await recordingCore();
	const {deps} = launchDeps();
	const launch = resolveSpaceLaunch(
		'K-1',
		undefined,
		SWITCHED_TO_PI,
		lastRan({kind: 'last-run', name: 'codex'}),
	);

	await ensureHerdrAgentSession(
		SPACE,
		spaceStartPolicies(SPACE, launch, tempDir('wt-'), deps).agent,
		core,
	);

	expect(runs[0]?.['argv']).toContainEqual(
		expect.stringMatching(/codex.*resume thread-9/),
	);
});

test("a herdr agent stays down when the agent profile its space last ran can't be read, and its companion starts", async () => {
	const {runs, core} = await recordingCore();
	const {deps} = launchDeps();
	const launch = resolveSpaceLaunch(
		'K-1',
		undefined,
		SWITCHED_TO_PI,
		lastRan({kind: 'unreadable', error: new Error('database is locked')}),
	);
	const policies = spaceStartPolicies(SPACE, launch, tempDir('wt-'), deps);
	clearRecentErrors();

	expect(await ensureHerdrAgentSession(SPACE, policies.agent, core)).toEqual({
		kind: 'held-back',
	});
	expect(runs).toStrictEqual([]);
	expect(getRecentErrors().map(error => error.message)).toContain(
		"Agent of K-1 not started: the agent profile it last ran can't be read",
	);
	expect(policies.companion.kind).toBe('start');
});

test('an agent started on config says its last-run agent profile is gone', async () => {
	const {deps} = launchDeps();
	const launch = resolveSpaceLaunch(
		'K-1',
		undefined,
		SWITCHED_TO_PI,
		lastRan({kind: 'last-run', name: 'zeta'}),
	);
	const {agent} = spaceStartPolicies(SPACE, launch, tempDir('wt-'), deps);
	clearRecentErrors();

	const prepared = agent.kind === 'start' ? await agent.prepare() : undefined;

	expect(prepared?.kind).toBe('prepared');
	expect(getRecentErrors().map(error => error.message)).toStrictEqual([
		'K-1 last ran agent profile "zeta", which is no longer defined; relaunching pi, so its conversation won\'t resume',
	]);
});

test('a space that brigade started says brigade is off, not that its agent is gone', () => {
	const launch = resolveSpaceLaunch('K-1', undefined, SWITCHED_TO_PI, {
		...lastRan({kind: 'last-run', name: 'opus:high'}),
		rosterLaunch: () => ({
			account: 'claude',
			from: null,
			sharesAccount: false,
		}),
	});
	expect(launch).toMatchObject({
		agent: {
			launch: {undefinedLastRun: expect.stringContaining('brigade is off')},
		},
	});
});

test("a space that can't go on with the profile of the name brigade ran says where it ran", async () => {
	const {roster: _roster, ...config} = await rosterConfig(
		`profiles: {}\n${OWN_PROFILES}`,
	);
	const roster = {account: 'codex-2', from: null, sharesAccount: false};
	const launch = resolveSpaceLaunch(
		'K-1',
		undefined,
		{kind: 'valid', config: {...config, brigade: {enabled: false}}},
		{
			...lastRan({kind: 'last-run', name: 'sol', roster}),
			rosterLaunch: () => roster,
		},
	);
	expect(launch).toMatchObject({
		agent: {
			profile: {name: 'claude'},
			launch: {
				undefinedLastRun: `"sol", which ran on brigade's account codex-2, where the config's own "sol" doesn't run`,
			},
		},
	});
});

/** How `key` launches beyond its agent profile, under `config`. */
function launchOf(
	key: string,
	stored: Partial<StoredLaunch>,
	config: Parameters<typeof testConfig>[0] = {},
) {
	const launch = resolveSpaceLaunch(
		key,
		undefined,
		{kind: 'valid', config: testConfig(config)},
		{...NEVER_RAN, ...stored},
	);
	if (launch.kind !== 'launch') throw new Error(launch.kind);
	return launch.agent.launch;
}

test('a launch says what its space is: the sous-chef, a station chef, a child of its parent, or a worker', () => {
	const sousChefMode = {sous_chef: {enabled: true}};
	expect(launchOf(MAIN_WORKTREE_KEY, {}, sousChefMode)).toStrictEqual({
		rules: false,
		role: 'sous-chef',
		sousChef: true,
		prompt: '/sous-chef',
	});
	expect(launchOf('K-1', {stationChef: true}, sousChefMode)).toStrictEqual({
		rules: false,
		role: 'station-chef',
		prompt: '/station-chef K-1',
	});
	expect(launchOf('K-2', {parent: 'K-1'}, sousChefMode)).toStrictEqual({
		rules: false,
		role: 'child',
		parent: 'K-1',
	});
	expect(launchOf('K-3', {}, sousChefMode)).toStrictEqual({
		rules: false,
		role: 'worker',
	});
});

test("a station chef's prompt takes its agent's skill prefix, and an agent that takes no first prompt gets none", () => {
	const on = (command: string) =>
		launchOf(
			'K-1',
			{stationChef: true},
			{agent_profile: 'a', agent_profiles: {a: {command}}},
		)?.prompt;
	expect(on('codex')).toBe('$station-chef K-1');
	expect(on('pi')).toBe(undefined);
});

test('a station chef that never ran launches on station_chef.agent_profile, and one that ran keeps its own', () => {
	const load = {
		kind: 'valid',
		config: testConfig({
			agent_profiles: {codex: {command: 'codex'}, pi: {command: 'pi'}},
			station_chef: {agent_profile: 'codex'},
		}),
	} as const;
	const agentOf = (stored: Partial<StoredLaunch>) => {
		const launch = resolveSpaceLaunch('K-1', undefined, load, {
			...NEVER_RAN,
			...stored,
		});
		if (launch.kind !== 'launch') throw new Error(launch.kind);
		return {profile: launch.agent.profile.name, ...launch.agent.launch};
	};

	expect(agentOf({stationChef: true})).toMatchObject({
		profile: 'codex',
		prompt: '$station-chef K-1',
	});
	expect(agentOf({}).profile).toBe('claude');
	expect(
		agentOf({stationChef: true, lastRun: {kind: 'last-run', name: 'pi'}})
			.profile,
	).toBe('pi');
});

// Claude's --name is what SendMessage addresses, so a station chef keeps its key
// for its children to report to. Its prompt names its issue as idow's launch
// does (start-agent-session.sh).
test('a station chef launches on its skill and its key, under its own key, a resumed launch too', async () => {
	setTestEnv(
		'PAPPARDELLE_CLAUDE_CONFIG_PATH',
		path.join(tempDir('claude-'), 'claude.json'),
	);
	const {deps} = launchDeps();
	const launch = resolveSpaceLaunch(
		'K-1',
		undefined,
		{kind: 'valid', config: testConfig()},
		{...NEVER_RAN, sessionId: () => 'sess-1', stationChef: true},
	);
	const {agent} = spaceStartPolicies(SPACE, launch, tempDir('wt-'), deps);

	const prepared = agent.kind === 'start' ? await agent.prepare() : undefined;

	expect(prepared?.kind === 'prepared' && prepared.launch.command).toBe(
		"claude --name K-1 --resume sess-1 '/station-chef K-1' || { printf '\\033[A\\033[2K'; [ ! -t 0 ]; } || claude --name K-1 '/station-chef K-1'",
	);
});

test('what the stores remember of a launch includes the station-chef mark and the parent, while that parent is open', async () => {
	const state = await testState({spaces: ['K-1', 'K-2']});
	await state.daos.spaceState.write('K-1', {stationChef: true});
	await state.daos.spaceParents.record({
		key: 'K-2',
		parent: 'K-1',
		kind: 'space',
		baseBranch: 'sd-epic',
	});

	expect(storedLaunchOf('K-1', state.daos)).toMatchObject({
		stationChef: true,
		parent: null,
	});
	expect(storedLaunchOf('K-2', state.daos)).toMatchObject({
		stationChef: false,
		parent: 'K-1',
	});

	await state.daos.registry.remove('K-1');
	expect(storedLaunchOf('K-2', state.daos).parent).toBe(null);
});

/** The rule file agy reads, as a launch with `launch` leaves it in a new checkout. */
async function agyRules(launch: AgentLaunchInputs['launch']): Promise<string> {
	setTestEnv(
		'PAPPARDELLE_AGY_SETTINGS_PATH',
		path.join(tempDir('agy-'), 'settings.json'),
	);
	const worktree = tempDir('wt-');
	execFileSync('git', ['init', '--quiet', worktree]);
	await prepareAgentLaunch(
		SPACE,
		{
			worktreePath: worktree,
			skipPermissions: false,
			profile: {...CODEX, name: 'agy', command: 'agy'},
			launch,
		},
		launchDeps().deps,
	);
	return readFileSync(
		path.join(worktree, '.agents', 'rules', 'pappardelle.md'),
		'utf8',
	);
}

test("a child's agy rules send its reports to its parent, never the sous-chef", async () => {
	const rules = await agyRules({rules: true, role: 'child', parent: 'K-0'});
	expect(rules).toContain(
		'Update `K-0` when blocked, done, opening a PR or changing plan.',
	);
	expect(rules).not.toContain('sous-chef');
});

test("a station chef's agy rules point it at its skill, and to the sous-chef only when sous-chef mode is on", async () => {
	expect(await agyRules({rules: true, role: 'station-chef'})).toContain(
		'You are a station chef: follow /station-chef. When sous-chef mode is on: Update `sous-chef` with `space_message` when blocked, done, opening a PR or changing plan.',
	);
});

test("every space program's env names the backend that runs it", async () => {
	const {deps} = launchDeps({backend: 'herdr-app'});
	const worktreePath = tempDir('wt-');
	const agent = await prepareAgentLaunch(
		SPACE,
		{worktreePath, skipPermissions: false, profile: CODEX},
		deps,
	);
	const companion = await prepareCompanionLaunch(
		SPACE,
		{worktreePath, command: 'gitui'},
		deps,
	);

	for (const prepared of [agent, companion]) {
		expect(
			prepared.kind === 'prepared' &&
				prepared.launch.env['PAPPARDELLE_BACKEND'],
		).toBe('herdr-app');
	}
});

test("the main space's programs name no space, whatever the server they run in inherited", async () => {
	const {deps} = launchDeps({backend: 'herdr'});
	const main = {repo: SPACE.repo, key: MAIN_WORKTREE_KEY};
	const worktreePath = tempDir('wt-');
	const agent = await prepareAgentLaunch(
		main,
		{worktreePath, skipPermissions: false, profile: CODEX},
		deps,
	);
	const companion = await prepareCompanionLaunch(
		main,
		{worktreePath, command: 'gitui'},
		deps,
	);

	for (const prepared of [agent, companion]) {
		if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
		const env = {PAPPARDELLE_SPACE: 'STA-9', ...prepared.launch.env};
		await rejectionOf(
			resolveTargetSpace({env, resolve: async raw => raw}),
			NoTargetSpaceError,
		);
	}
});

test("Claude in main launches under the repo's name, so ListAgents tells repos apart", async () => {
	const {deps} = launchDeps({backend: 'herdr'});
	const worktreePath = tempDir('wt-');
	const main = {repo: 'r', key: MAIN_WORKTREE_KEY};
	const name = async (space: SpaceRef, sousChef?: true) => {
		const prepared = await prepareAgentLaunch(
			space,
			{
				worktreePath,
				skipPermissions: false,
				profile: DEFAULT_RESOLVED_AGENT_PROFILE,
				launch: {rules: false, ...(sousChef ? {sousChef} : {})},
			},
			deps,
		);
		if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
		return /--name (\S+)/.exec(prepared.launch.command)?.[1];
	};

	expect(await name(main, true)).toBe('r-sous-chef');
	expect(await name(main)).toBe('r-main');
	expect(await name(SPACE)).toBe('K-1');
});

/** What a tmux `new-session` for an agent starts. */
function tmuxStart(args: readonly string[]) {
	const env: Record<string, string> = {};
	for (const [index, arg] of args.entries()) {
		if (arg !== '-e') continue;
		const pair = args[index + 1]!;
		env[pair.slice(0, pair.indexOf('='))] = pair.slice(pair.indexOf('=') + 1);
	}

	const gate = args.findIndex(arg => arg.startsWith('pappardelle-status-'));
	return {
		argv: args.slice(gate + 1, args.indexOf(';')),
		cwd: args[args.indexOf('-c') + 1]!,
		env,
	};
}

test('tmux and herdr start the same prepared launch, and only tmux hands it a resume token', async () => {
	const repo = TEST_REPO;
	const {spaces} = await testTmuxSpaces(repo, ['K-1']);
	const launch: PreparedLaunch = {
		command: 'codex',
		reportExit: true,
		cwd: tempDir('wt-'),
		env: {PAPPARDELLE_SPACE: 'K-1', PAPPARDELLE_BACKEND: 'tmux', A: 'x=y'},
	};
	const policy: StartPolicy = {
		kind: 'start',
		prepare: async () => ({kind: 'prepared', launch}),
	};

	const calls: string[][] = [];
	const run: AsyncTmuxRunner = answering(async args => {
		calls.push(args);
		if (args.includes('has-session')) return tmuxRefused('no session');
		return '';
	});
	expect(await ensureAgentSession(spaces, 'K-1', policy, run)).toEqual({
		kind: 'started',
	});
	const {runs, core} = await recordingCore();
	expect(
		await ensureHerdrAgentSession({repo, key: 'K-1'}, policy, core),
	).toEqual({kind: 'started'});

	const started = tmuxStart(calls.find(args => args.includes('new-session'))!);
	const tokenFile = started.argv[6]!;
	expect(tokenFile).not.toBe('');
	expect(started).toStrictEqual({
		argv: launchArgv(launch, {tokenFile}),
		cwd: launch.cwd,
		env: launch.env,
	});
	expect({
		argv: runs[0]?.['argv'],
		cwd: runs[0]?.['cwd'],
		env: runs[0]?.['env'],
	}).toStrictEqual({
		argv: launchArgv(launch),
		cwd: launch.cwd,
		env: launch.env,
	});
});

/** A `codex` first on PATH that logs each call and starts no daemon. */
function stubCodexOnPath(exitCode: number) {
	const dir = tempDir('alc-codex-');
	const log = path.join(dir, 'calls.log');
	writeFileSync(
		path.join(dir, 'codex'),
		`#!/bin/sh\necho "$*" >> '${log}'\nexit ${exitCode}\n`,
		{mode: 0o755},
	);
	setTestEnv('PATH', `${dir}:${process.env['PATH']}`);
	setTestEnv('CODEX_HOME', '/codex-home');
	return () => (existsSync(log) ? readFileSync(log, 'utf8') : '');
}

async function launchedCommand(profile: ResolvedAgentProfile) {
	const {deps} = launchDeps();
	const prepared = await prepareAgentLaunch(
		SPACE,
		{
			worktreePath: tempDir('wt-'),
			skipPermissions: false,
			profile,
			sessionId: 'abc',
		},
		deps,
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	return prepared.launch.command;
}

test('a Codex agent starts its daemon and attaches to it ahead of its args and resume', async () => {
	const calls = stubCodexOnPath(0);

	const command = await launchedCommand({
		...CODEX,
		args: '--yolo',
		resumeArgs: 'resume {session_id}',
	});

	expect(calls()).toBe('app-server daemon start\n');
	expect(command).toStartWith(
		"codex --remote 'unix:///codex-home/app-server-control/app-server-control.sock' --yolo resume abc",
	);
});

test('a Codex agent whose daemon fails to start launches as it did without one', async () => {
	stubCodexOnPath(1);

	expect(
		await launchedCommand({...CODEX, args: '--yolo', resumeArgs: undefined}),
	).toBe('codex --yolo');
});

test('other agents start no Codex daemon', async () => {
	const calls = stubCodexOnPath(0);

	expect(await launchedCommand(DEFAULT_RESOLVED_AGENT_PROFILE)).not.toContain(
		'--remote',
	);
	expect(calls()).toBe('');
});

test('an agent of the roster is started and resumed by brigade, and only its own login uses the shared daemon', async () => {
	const daemon = stubCodexOnPath(0);
	const launched = async (sol: Record<string, unknown>) => {
		const {deps, recorded} = launchDeps();
		const config = await rosterConfig(
			"profiles: {}\nagent_env: {A: '1'}",
			rosterAgents({sol}),
		);
		const prepared = await prepareAgentLaunch(
			SPACE,
			{
				worktreePath: tempDir('wt-'),
				skipPermissions: false,
				profile: getNamedAgentProfile(config, 'sol:high'),
				stored: {
					rosterLaunch: () => ({
						account: sol['account'] === undefined ? 'codex' : 'codex-2',
						from: null,
						sharesAccount: false,
					}),
					sessionId: () => 'abc',
				},
			},
			{...deps, brigade: answeringBrigade(brigadeAgents({sol}))},
		);
		if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
		return {launch: prepared.launch, recorded: recorded.get(SPACE.key)};
	};

	const own = await launched({});
	const open = "'/bin/brigade' open sol --account codex --effort high --";
	expect(own.launch.command).toStartWith(`${open} --remote 'unix:`);
	expect(own.launch.command.split(open)).toHaveLength(3);
	expect(own.launch).toMatchObject({resumable: false, env: {A: '1'}});
	expect(own.recorded).toStrictEqual({
		name: 'sol:high',
		isClaude: false,
		roster: {account: 'codex', from: null, sharesAccount: false},
	});

	const calls = daemon();
	const other = await launched({account: 'codex-2', source: 'user'});
	expect(other.launch.command).toStartWith(
		"'/bin/brigade' open sol --account codex-2 --effort high -- resume",
	);
	expect(daemon()).toBe(calls);
});

test('an old profile takes no conversation its name left on another account', async () => {
	const sessionOf = async (sharesAccount: boolean) => {
		const {deps} = launchDeps();
		const prepared = await prepareAgentLaunch(
			SPACE,
			{
				worktreePath: tempDir('wt-'),
				skipPermissions: false,
				profile: DEFAULT_RESOLVED_AGENT_PROFILE,
				sessionId: 'abc',
				stored: {
					rosterLaunch: () => ({
						account: 'claude-2',
						from: 'claude',
						sharesAccount,
					}),
					sessionId: () => 'abc',
				},
			},
			deps,
		);
		if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
		return /--resume \S+|--continue/.exec(prepared.launch.command)?.[0];
	};

	expect(await sessionOf(true)).toBe('--resume abc');
	expect(await sessionOf(false)).toBeUndefined();
});

/** What `key` launches with brigade on, off and on again, with the config's own profiles there throughout or only while it is off. */
async function acrossTheSwitch(
	key: string,
	name: string,
	{keepsProfiles = true, own = OWN_PROFILES, agents = brigadeAgents()} = {},
) {
	stubCodexOnPath(1);
	const {daos} = await testState({spaces: ['K-1']});
	const {deps} = launchDeps({
		states: daos.spaceState,
		brigade: answeringBrigade(agents),
	});
	const named = `profiles: {}\nagent_profile: '${name}'\nagents: {commis: {agent_profile: '${name}'}}\n`;
	const on = await rosterConfig(
		named + (keepsProfiles ? own : ''),
		rosterOf(agents),
	);
	const {roster: _roster, ...off} = await rosterConfig(named + own);
	const commands: string[] = [];
	for (const config of [on, {...off, brigade: {enabled: false}}, on]) {
		const launch = resolveSpaceLaunch(
			key,
			undefined,
			{kind: 'valid', config},
			storedLaunchOf(key, daos),
			TEST_REPO,
		);
		if (launch.kind !== 'launch') throw new Error(launch.kind);
		const prepared = await prepareAgentLaunch(
			{repo: TEST_REPO, key},
			{...launch.agent, worktreePath: tempDir('wt-')},
			deps,
		);
		if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
		if (commands.length === 0)
			await daos.agentSessions.restore(
				key,
				new Map([
					[
						daos.spaceState.read(key)!.agentProfile!.name,
						{sessionId: 'first-session', pid: null, started: null},
					],
				]),
			);
		commands.push(prepared.launch.command);
	}

	return commands;
}

const OWN_PROFILES = `agent_profiles:
  'claude-local:high': {command: claude-local, is_claude: true, effort: high}
  sol: {command: codex, model: gpt-6.2-sol}
`;

test.each([
	['K-1', 'claude-local:high', true],
	['K-1', 'claude-local:high', false],
	['K-1', 'sol', true],
	['K-1', 'sol', false],
	['commis', 'claude-local:high', true],
	['commis', 'claude-local:high', false],
	['commis', 'sol', false],
])(
	'%s on %s keeps its conversation when brigade is turned off, and on again (its profile kept: %p)',
	async (key, name, keepsProfiles) => {
		const [on, off, again] = await acrossTheSwitch(key, name, {keepsProfiles});
		expect(on).toContain("'/bin/brigade' open");
		expect(off).not.toContain('brigade');
		expect(off).toContain('first-session');
		expect(again).toContain('first-session');
	},
);

test.each([
	[
		'another account',
		{sol: {account: 'codex-2', source: 'user'}},
		OWN_PROFILES,
	],
	[
		'another harness',
		{},
		'agent_profiles: {sol: {command: claude, model: opus}}',
	],
])(
	'a space whose profile runs on %s starts fresh when brigade is turned off, and says why',
	async (_, over, own) => {
		clearRecentErrors();
		const [, off] = await acrossTheSwitch('K-1', 'sol', {
			keepsProfiles: false,
			own,
			agents: brigadeAgents(over),
		});
		expect(off).not.toMatch(/first-session|--continue/);
		expect(getRecentErrors().map(error => error.message)).toContainEqual(
			expect.stringMatching(
				/^K-1: sol last ran on brigade's account codex.*the config's own "sol" doesn't run/,
			),
		);
	},
);

test('a role opens on the prompt of the harness brigade starts', async () => {
	stubCodexOnPath(1);
	const {deps} = launchDeps();
	// The kept roster has the agent in claude, and brigade moved it to codex.
	const config = await rosterConfig('profiles: {}');
	const moved = brigadeAgents()
		.filter(({name}) => name === 'sol')
		.map(agent => ({...agent, name: 'opus'}));
	const prepared = await prepareAgentLaunch(
		SPACE,
		{
			worktreePath: tempDir('wt-'),
			skipPermissions: false,
			profile: getNamedAgentProfile(config, 'opus'),
			launch: {rules: false, prompt: 'for claude'},
			rolePrompt: ({command}) => `for ${command}`,
		},
		{...deps, brigade: answeringBrigade(moved)},
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	expect(prepared.launch.command).toContain('for codex');
	expect(prepared.launch.command).not.toContain('for claude');
});

const WITH_PARTNERS = {
	kind: 'valid',
	config: testConfig({
		agents: {
			bot: {attach: {socket: 'bot', session: 'bot'}},
			reviewer: {initialization_command: 'review-queue'},
		},
	}),
} as const;

test("an attach partner's pane runs only the attach loop: no agent of its own, no trust, no recorded profile", async () => {
	const launch = resolveSpaceLaunch(
		'bot',
		undefined,
		WITH_PARTNERS,
		NEVER_RAN,
		'r',
	);
	if (launch.kind !== 'launch') throw new Error(launch.kind);
	const {deps, recorded} = launchDeps({mainRepoRoot: () => '/repo'});
	const prepared = await prepareAgentLaunch(
		{repo: 'r', key: 'bot'},
		{...launch.agent, worktreePath: '/repo'},
		deps,
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	expect(prepared.launch.command).toContain(
		"attach-session -f ignore-size -t '=bot'",
	);
	expect(prepared.launch.command).not.toContain('claude');
	// An exit is the tmux client's, not an agent's.
	expect(prepared.launch.reportExit).toBe(false);
	expect(prepared.launch.cwd).toBe('/repo');
	expect(prepared.launch.env['PAPPARDELLE_SPACE']).toBe('bot');
	expect(prepared.launch.env['PAPPARDELLE_REPO']).toBe('r');
	expect(recorded.size).toBe(0);
});

test('a launched partner starts fresh under its own name, as its own space, on any backend', async () => {
	const launch = resolveSpaceLaunch(
		'reviewer',
		undefined,
		WITH_PARTNERS,
		NEVER_RAN,
		'r',
	);
	if (launch.kind !== 'launch') throw new Error(launch.kind);
	const {deps, recorded} = launchDeps({backend: 'rex'});
	const prepared = await prepareAgentLaunch(
		{repo: 'r', key: 'reviewer'},
		{...launch.agent, worktreePath: tempDir('wt-')},
		deps,
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	expect(prepared.launch.command).toContain('--name reviewer');
	// --continue in the main checkout would resume the sous-chef's conversation.
	expect(prepared.launch.command).not.toContain('--continue');
	expect(prepared.launch.command).toContain('review-queue');
	expect(prepared.launch.reportExit).toBe(true);
	expect(prepared.launch.env['PAPPARDELLE_SPACE']).toBe('reviewer');
	expect(recorded.get('reviewer')).toStrictEqual({
		name: 'claude',
		isClaude: true,
	});
});

test('a launched partner resumes the session recorded under its own key', async () => {
	const launch = resolveSpaceLaunch(
		'reviewer',
		undefined,
		WITH_PARTNERS,
		{...NEVER_RAN, sessionId: () => 'abc-123'},
		'r',
	);
	if (launch.kind !== 'launch') throw new Error(launch.kind);
	const prepared = await prepareAgentLaunch(
		{repo: 'r', key: 'reviewer'},
		{...launch.agent, worktreePath: tempDir('wt-')},
		launchDeps().deps,
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	expect(prepared.launch.command).toContain('--resume abc-123');
});

test("a launched Codex partner stays off the daemon, whose MCP server would be the main space's", async () => {
	const calls = stubCodexOnPath(0);
	const home = tempDir('alc-home-');
	writeFileSync(
		path.join(home, 'config.toml'),
		'[mcp_servers.pappardelle]\ncommand = "pappardelle"\n',
	);
	setTestEnv('CODEX_HOME', home);
	const launch = resolveSpaceLaunch(
		'reviewer',
		undefined,
		{
			kind: 'valid',
			config: testConfig({
				agent_profiles: {codex: {command: 'codex'}},
				agents: {reviewer: {agent_profile: 'codex'}},
			}),
		},
		NEVER_RAN,
		'r',
	);
	if (launch.kind !== 'launch') throw new Error(launch.kind);
	const {deps} = launchDeps();
	const prepared = await prepareAgentLaunch(
		{repo: 'r', key: 'reviewer'},
		{...launch.agent, worktreePath: tempDir('wt-')},
		deps,
	);
	if (prepared.kind !== 'prepared') throw new Error(prepared.kind);
	expect(calls()).toBe('');
	expect(prepared.launch.command).toMatch(
		/^codex -c 'mcp_servers\.pappardelle\.env_vars=\[.*"PAPPARDELLE_SPACE".*\]'/,
	);
});
