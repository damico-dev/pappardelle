// Spaces launched on brigade's roster end to end, with a fake brigade and stub
// agents: a space opened before brigade was turned on, an old agent profile's
// name, a name of the roster, a profile no agent stands for, a brigade that
// fails, one that refuses to open, brigade turned off and on, a second account, a partner agent on a
// wrapper of its own, and a switch between two agents of the roster.
//
//   bun scripts/integration-tests.ts roster-launch [--backend=rex]
//
// Rex runs only on a server of the check's own, started here.

import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import {
	ensuredRunning,
	prepareAgentLaunch,
	resolveSpaceLaunch,
	storedLaunchOf,
} from '../source/agent-launch.ts';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {launchBrigade, readNeededRoster} from '../source/brigade/launch.ts';
import {configPathsOf} from '../source/config.ts';
import {fileConfigSource, openConfig} from '../source/config-repository.ts';
import {isPidAlive} from '../source/file-lock.ts';
import {recordPartnerIdentities} from '../source/partner-agents.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {runProcess, succeeded} from '../source/subprocess.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {
	agentsReport,
	READ_AT,
	secondClaudeAccount,
	WEEK_RESET,
} from '../test/helpers/brigade-reports.ts';
import {fakeBrigadeIn} from '../test/helpers/fake-brigade.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import {startRexServer} from './rex-server.ts';
import {projectRoot} from './source-binary.ts';
import type {StubRun} from './switch-agent-stub.ts';

assert.match(
	homedir(),
	/^\/tmp\/ph-/,
	'Run it through scripts/integration-tests.ts',
);
const backendName = process.argv.includes('--backend=rex') ? 'rex' : 'tmux';
const harness = new StatusHarness();
const originalDirectory = process.cwd();
let rexServer: number | undefined;

try {
	const bin = path.join(harness.root, 'bin');
	const main = path.join(harness.root, 'project');
	mkdirSync(bin);
	mkdirSync(main);
	const script = (name: string, body: string) => {
		writeFileSync(path.join(bin, name), `#!/bin/sh\n${body}\n`);
		chmodSync(path.join(bin, name), 0o755);
	};
	for (const cli of ['claude', 'codex', 'agy'])
		script(
			cli,
			`exec '${process.execPath}' '${path.join(projectRoot, 'integration-tests/switch-agent-stub.ts')}' ${cli} "$@"`,
		);
	script('claude-local', 'exec claude --model local "$@"');
	script(
		'pappardelle',
		`[ "$1" = --internal-runtime ] || exit 2
shift
exec '${process.execPath}' --no-env-file --config=/dev/null '${path.join(projectRoot, 'source/runtime-cli.ts')}' "$@"`,
	);
	script(
		'bd',
		`printf '%s\\n' '[{"id":"demo-5","title":"Paint the shed","description":"All four walls","status":"open"}]'`,
	);
	fakeBrigadeIn(bin);
	writeFileSync(
		path.join(harness.root, 'plan.json'),
		JSON.stringify({mine: 'take-up', shared: 'take-up'}),
	);
	process.env['PATH'] = `${bin}:${process.env['PATH']}`;
	process.env['PAPPARDELLE_BACKEND'] = backendName;

	const git = (cwd: string, ...args: string[]) =>
		execFileSync(
			'git',
			['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
			{cwd, encoding: 'utf8'},
		);
	git(main, 'init', '--quiet', '-b', 'main');
	const configure = (enabled: boolean) => {
		writeFileSync(
			path.join(main, '.pappardelle.yml'),
			JSON.stringify({
				version: 1,
				issue_tracker: {provider: 'beads'},
				default_profile: 'fixture',
				profiles: {
					fixture: {display_name: 'Fixture', keywords: []},
					unmatched: {display_name: 'Unmatched', agent_profile: 'mythos'},
					...(enabled && {
						roster: {display_name: 'Roster', agent_profile: 'sol:high'},
					}),
				},
				brigade: {enabled},
				agent_env: {STUB_ROOT: harness.root, STUB_PROFILE: 'shared'},
				agent_profiles: {
					mine: {
						command: 'claude',
						model: 'opus',
						env: {STUB_PROFILE: 'mine'},
					},
					mythos: {
						command: 'claude',
						model: 'mythos',
						env: {STUB_PROFILE: 'mythos'},
					},
					// The way back from a config that names the roster's agents.
					...(!enabled && {
						'sol:high': {
							command: 'codex',
							model: 'gpt-6.2-sol',
							effort: 'high',
							env: {STUB_PROFILE: 'shared'},
						},
					}),
					'local-claude': {
						command: 'claude-local',
						is_claude: true,
						env: {STUB_PROFILE: 'mine'},
					},
				},
				agent_profile: 'mine',
				agents: {
					bot: {
						agent_profile: 'local-claude',
						initialization_command: 'Read the queue',
					},
				},
			}),
		);
	};

	configure(false);
	git(main, 'add', '.');
	git(main, 'commit', '--quiet', '-m', 'first');
	if (backendName === 'rex') rexServer = await startRexServer(harness.root);

	process.chdir(main);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	await prepareStateDb({stateDir: harness.stateDir});
	const daos = createStateDaos({repo, stateDir: harness.stateDir});
	const config = await openConfig(
		fileConfigSource({paths: configPathsOf({kind: 'checkout', checkout})}),
	);
	const {runtime} = createBackend(
		backendName,
		await processBackendDeps(daos, {
			settings: await readSettings(process.env),
			config,
			checkout,
		}),
	);

	const runs = (): StubRun[] => {
		const file = path.join(harness.root, 'runs.jsonl');
		return existsSync(file)
			? readFileSync(file, 'utf8')
					.trim()
					.split('\n')
					.map(line => JSON.parse(line) as StubRun)
			: [];
	};

	const worktreeOf = (key: string) =>
		key === 'bot' ? main : path.join(harness.root, key);

	/** Starts the space's agent as the TUI does. */
	const launchAgent = async (key: string, prompt?: string) => {
		const launch = resolveSpaceLaunch(
			key,
			undefined,
			config.current().load,
			storedLaunchOf(key, daos),
			repo,
		);
		assert.ok(launch.kind === 'launch', JSON.stringify(launch));
		const space = {repo, key};
		const started = await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () =>
				prepareAgentLaunch(
					space,
					{
						...launch.agent,
						launch: {rules: false, ...launch.agent.launch, prompt},
					},
					{
						backend: backendName,
						mainRepoRoot: () => main,
						worktreePath: async () => worktreeOf(key),
						stateDb: daos.dbPath,
						states: daos.spaceState,
						brigade: launchBrigade(config),
					},
				),
		});
		assert.ok(ensuredRunning(started), JSON.stringify(started));
	};

	/** What starting the space's agent runs. */
	const start = async (key: string, prompt?: string): Promise<StubRun> => {
		const count = runs().length;
		await launchAgent(key, prompt);
		const seen = await untilSeen(
			runs,
			all => all.length > count,
			`the agent of ${key} runs`,
			60_000,
		);
		return seen.at(-1)!;
	};

	const createSpace = async (key: string, profile = 'fixture') => {
		const worktree = worktreeOf(key);
		git(main, 'worktree', 'add', '--quiet', '-b', key, worktree);
		await daos.spaceIdentities.record(
			newSpaceIdentity({
				repo,
				key,
				worktreePath: worktree,
				socket: harness.socket,
			}),
		);
		await daos.registry.add(key);
		await daos.spaceState.write(key, {profile});
	};

	const open = async (key: string, profile?: string) => {
		await createSpace(key, profile);
		return start(key, 'Paint the shed red');
	};

	const reopen = async (key: string, {pid}: StubRun) => {
		// A tmux server that died leaves the resume records, which a kill drops.
		if (backendName === 'tmux') await harness.tmux(['kill-server']);
		else await runtime.kill({repo, key});
		await untilSeen(
			() => isPidAlive(pid),
			alive => !alive,
			`the agent of ${key} has ended`,
		);
		return start(key);
	};

	const recorded = (key: string) => daos.spaceState.read(key)?.agentProfile;

	const before = await open('demo-1');
	assert.deepEqual(before.args.slice(0, 2), ['--model', 'opus']);
	assert.equal(before.account, undefined);
	assert.ok(before.hasResumeToken);

	await recordPartnerIdentities(daos.spaceIdentities, config.current().config, {
		repo,
		mainRoot: main,
		socket: harness.socket,
	});
	const partner = await start('bot');
	assert.deepEqual(partner.args.slice(0, 2), ['--model', 'local']);
	assert.equal(partner.account, undefined);

	configure(true);
	await config.refresh();
	await readNeededRoster(config);
	assert.ok(config.current().config?.roster?.agents);

	const still = await reopen('demo-1', before);
	assert.equal(still.profile, 'mine');
	assert.equal(still.account, undefined, 'started without brigade');
	assert.equal(still.sessionId, before.sessionId);
	assert.equal(recorded('demo-1')?.name, 'mine');
	if (backendName === 'tmux') assert.equal(still.args[0], '--from-record');
	console.log(
		'PASS a space opened before the switch resumes on its old agent profile',
	);

	const old = await open('demo-2');
	assert.equal(old.account, 'claude');
	assert.equal(old.profile, 'mine', 'its own env');
	assert.deepEqual(old.args.slice(0, 2), ['--model', 'opus']);
	assert.equal(old.args.filter(arg => arg === '--model').length, 1);
	assert.deepEqual(recorded('demo-2'), {
		name: 'opus',
		isClaude: true,
		roster: {account: 'claude', from: 'mine', sharesAccount: true},
	});
	const oldAgain = await reopen('demo-2', old);
	assert.equal(oldAgain.account, 'claude');
	assert.equal(oldAgain.sessionId, old.sessionId);
	assert.ok(!oldAgain.args.includes('--from-record'));
	assert.ok(!old.hasResumeToken);
	console.log(
		"PASS an old agent profile's name starts on its roster agent, and resumes there",
	);

	const partnerAgain = await reopen('bot', partner);
	assert.equal(partnerAgain.account, 'local');
	assert.equal(partnerAgain.sessionId, partner.sessionId);
	assert.equal(recorded('bot')?.name, 'claude-local');
	console.log(
		"PASS a partner agent on a wrapper's profile goes on with its conversation on brigade's account for it",
	);

	const limited = {
		state: 'limited',
		limit: {since: READ_AT, message: 'quota reached', until: WEEK_RESET},
	};
	const twoAccounts = (first = {}) =>
		agentsReport({opus: first}, {opus: [secondClaudeAccount]});
	fakeBrigadeIn(bin, {agents: twoAccounts(limited)});
	const second = await open('demo-6');
	assert.equal(second.account, 'claude-2');
	fakeBrigadeIn(bin, {agents: twoAccounts()});
	const secondAgain = await reopen('demo-6', second);
	assert.equal(secondAgain.account, 'claude-2');
	assert.equal(secondAgain.sessionId, second.sessionId);
	fakeBrigadeIn(bin);
	console.log(
		'PASS a space starts on the account with room, and resumes there once the other has room again',
	);

	const named = await open('demo-3', 'roster');
	assert.equal(named.account, 'codex');
	assert.equal(named.profile, 'shared', 'the shared env');
	assert.deepEqual(named.args.slice(0, 4), [
		'-m',
		'gpt-6.2-sol',
		'-c',
		'model_reasoning_effort=high',
	]);
	assert.equal(recorded('demo-3')?.name, 'sol:high');
	console.log('PASS a name of the roster starts at its effort');

	configure(false);
	await config.refresh();
	const spaceOff = await reopen('demo-3', named);
	assert.equal(spaceOff.account, undefined);
	assert.equal(spaceOff.sessionId, named.sessionId);
	const partnerOff = await reopen('bot', partnerAgain);
	assert.equal(partnerOff.account, undefined);
	assert.equal(partnerOff.sessionId, partner.sessionId);
	configure(true);
	await config.refresh();
	const spaceOn = await reopen('demo-3', spaceOff);
	assert.equal(spaceOn.account, 'codex');
	assert.equal(spaceOn.sessionId, named.sessionId);
	const partnerOn = await reopen('bot', partnerOff);
	assert.equal(partnerOn.account, 'local');
	assert.equal(partnerOn.sessionId, partner.sessionId);
	console.log(
		'PASS a space and a partner keep their conversation when brigade is turned off, and on again',
	);

	const unmatched = await open('demo-4', 'unmatched');
	assert.equal(unmatched.account, undefined);
	assert.deepEqual(unmatched.args.slice(0, 2), ['--model', 'mythos']);
	assert.equal(recorded('demo-4')?.name, 'mythos');
	console.log('PASS a profile no roster agent stands for launches as before');

	fakeBrigadeIn(bin, {
		body: `if [ "$1 $2" = 'open sol' ]; then echo 'brigade: codex is logged out' >&2; exit 1; fi
[ "$1" = open ] || cat "$(dirname "$0")/brigade-$1.json"`,
	});
	await createSpace('demo-7', 'roster');
	await launchAgent('demo-7');
	const screen = await untilSeen(
		async () => {
			const seen = await runtime.capture({repo, key: 'demo-7'}, 40);
			return seen.kind === 'screen' ? seen.text : '';
		},
		text => text.includes('codex is logged out'),
		"the space's pane says why brigade refused",
	);
	assert.ok(!screen.includes('command not found'));
	console.log("PASS a launch brigade refuses says why in the space's pane");

	fakeBrigadeIn(bin, {body: 'echo "brigade: bad roster" >&2; exit 1'});
	const without = await open('demo-5');
	assert.equal(without.account, undefined);
	assert.deepEqual(without.args.slice(0, 2), ['--model', 'opus']);
	const namedWithout = await reopen('demo-2', oldAgain);
	assert.equal(namedWithout.account, undefined);
	assert.equal(namedWithout.sessionId, old.sessionId);
	fakeBrigadeIn(bin);
	const backOn = await reopen('demo-5', without);
	assert.equal(backOn.account, 'claude');
	assert.equal(backOn.sessionId, without.sessionId);
	console.log(
		'PASS a brigade that fails stops no launch, and the conversation goes on once it is back',
	);

	const switchTo = async (profile: string) => {
		const outcome = await runProcess(
			process.execPath,
			[
				path.join(projectRoot, 'source/cli.tsx'),
				'switch-agent',
				'demo-5',
				'--agent-profile',
				profile,
			],
			{cwd: main, env: process.env, timeoutMs: 120_000},
		);
		assert.ok(succeeded(outcome), JSON.stringify(outcome));
		return runs().at(-1)!;
	};

	const switched = await switchTo('sol');
	assert.equal(switched.account, 'codex');
	assert.ok(switched.handoff?.includes('Paint the shed red'));
	assert.equal(recorded('demo-5')?.name, 'sol');
	const back = await switchTo('opus');
	assert.equal(back.account, 'claude');
	assert.equal(back.sessionId, without.sessionId);
	console.log(
		'PASS a space switches between agents of the roster, each on its own account and conversation',
	);

	for (const key of [
		'demo-1',
		'demo-2',
		'demo-3',
		'demo-4',
		'demo-5',
		'demo-6',
		'demo-7',
		'bot',
	])
		await runtime.kill({repo, key});
	daos.disconnectStatusDaemon();
} finally {
	process.chdir(originalDirectory);
	if (rexServer) process.kill(rexServer);
	await harness.cleanup();
}
