// What the agent-switch checks share: a repo with one space, stub agents for
// claude, codex and agy, and a backend of the check's own. The verbs run the
// real CLI, and the stubs report through the real hooks.
//
// Rex runs only on a server of the check's own, started here.

import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import {once} from 'node:events';
import {homedir} from 'node:os';
import path from 'node:path';
import {
	ensuredRunning,
	prepareAgentLaunch,
	prepareCompanionLaunch,
	resolveSpaceLaunch,
	storedLaunchOf,
} from '../source/agent-launch.ts';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {configPathsOf} from '../source/config.ts';
import {fileConfigSource, openConfig} from '../source/config-repository.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {
	StatusHarness,
	projectRoot,
	untilSeen,
} from './program-status-harness.ts';
import type {StubPlan, StubRun} from './switch-agent-stub.ts';

export const KEY = 'demo-1';
export const backendName = process.argv.includes('--backend=rex')
	? 'rex'
	: 'tmux';

export type SwitchFixture = Awaited<ReturnType<typeof build>>;

/** Runs `check` against a new fixture, and stops all it started. */
export async function withSwitchFixture(
	config: Record<string, unknown>,
	check: (fixture: SwitchFixture) => Promise<void>,
): Promise<void> {
	assert.match(
		homedir(),
		/^\/tmp\/ph-/,
		'Run it through scripts/integration-tests.ts',
	);
	const harness = new StatusHarness();
	const originalDirectory = process.cwd();
	const pidFile = path.join(harness.root, 'rex.pid');
	try {
		const fixture = await build(harness, pidFile, config);
		await check(fixture);
		await fixture.runtime.kill(fixture.space);
		fixture.daos.disconnectStatusDaemon();
	} finally {
		process.chdir(originalDirectory);
		if (existsSync(pidFile))
			process.kill(Number(readFileSync(pidFile, 'utf8')));
		await harness.cleanup();
	}
}

async function build(
	harness: StatusHarness,
	pidFile: string,
	extraConfig: Record<string, unknown>,
) {
	const bin = path.join(harness.root, 'bin');
	const main = path.join(harness.root, 'project');
	const worktree = path.join(harness.root, 'worktree');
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
	// Timers belong to the user's own service manager.
	for (const manager of ['systemd-run', 'systemctl', 'launchctl'])
		script(manager, 'exit 0');
	// Prints the reports a check wrote, the refreshed ones once it was asked to
	// read the quotas again.
	script(
		'brigade',
		`cd '${harness.root}' || exit
case "$*" in *--refresh*) cp fresh.json agents.json ;; esac
cat "$1.json"`,
	);
	// Off tmux the hooks ask the binary which space they run in. This one is
	// found before an installed one.
	script(
		'pappardelle',
		`[ "$1" = --internal-runtime ] || exit 2
shift
exec '${process.execPath}' --no-env-file --config=/dev/null '${path.join(projectRoot, 'source/runtime-cli.ts')}' "$@"`,
	);
	script(
		'bd',
		`id=${KEY}
for word in "$@"; do case "$word" in demo-*) id=$word ;; esac; done
printf '[{"id":"%s","title":"Paint the shed","description":"All four walls","status":"open"}]\\n' "$id"`,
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
	const stub = (profile: string, cli: string) => ({
		command: path.join(bin, cli),
		env: {STUB_PROFILE: profile, STUB_ROOT: harness.root},
	});
	writeFileSync(
		path.join(main, '.pappardelle.yml'),
		JSON.stringify({
			version: 1,
			issue_tracker: {provider: 'beads'},
			default_profile: 'fixture',
			companion_command: 'cat',
			profiles: {fixture: {display_name: 'Fixture', keywords: []}},
			agent_profiles: {
				opus: {...stub('opus', 'claude'), model: 'claude-opus-5-6'},
				sonnet: stub('sonnet', 'claude'),
				sol: stub('sol', 'codex'),
				neon: stub('neon', 'agy'),
				chef: stub('chef', 'claude'),
			},
			workspace_aware_agents: true,
			sous_chef: {enabled: true, agent_profile: 'chef'},
			agent_profile: 'opus',
			...extraConfig,
		}),
	);
	git(main, 'add', '.');
	git(main, 'commit', '--quiet', '-m', 'first');
	git(main, 'worktree', 'add', '--quiet', '-b', KEY, worktree);
	writeFileSync(path.join(worktree, 'half-done.txt'), 'a wall\n');

	if (backendName === 'rex') {
		const socket = path.join(harness.root, 'rex.sock');
		process.env['REX_SERVER'] = `unix://${socket}`;
		// An orphan, as a user's is: the agents' hooks look for the shell that
		// started the agent, and would find the check's own above the server.
		execFileSync(
			'setsid',
			[
				'--fork',
				'sh',
				'-c',
				'echo $$ > "$1"; shift; exec "$@"',
				'sh',
				pidFile,
				'rex',
				'server',
				'run',
				'--listen',
				`unix://${socket}`,
				'--config',
				path.join(harness.root, 'init.lua'),
				'--state-dir',
				path.join(harness.root, 'rex-state'),
				'--restore=false',
				'--log-level=error',
			],
			{stdio: 'ignore'},
		);
		await untilSeen(() => existsSync(socket), Boolean, 'the Rex server starts');
	}

	const plan = (behaviours: StubPlan) => {
		writeFileSync(
			path.join(harness.root, 'plan.json'),
			JSON.stringify(behaviours),
		);
	};
	plan({opus: 'take-up', sonnet: 'take-up', sol: 'take-up', neon: 'take-up'});

	process.chdir(main);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	await prepareStateDb({stateDir: harness.stateDir});
	const daos = createStateDaos({repo, stateDir: harness.stateDir});
	await daos.spaceIdentities.record(
		newSpaceIdentity({
			repo,
			key: KEY,
			worktreePath: worktree,
			socket: harness.socket,
		}),
	);
	await daos.registry.add(KEY);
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
	const nextRun = async (count: number, profile: string) => {
		const seen = await untilSeen(
			runs,
			all => all.length > count,
			`${profile} runs`,
			60_000,
		);
		const run = seen.at(-1)!;
		assert.equal(run.profile, profile);
		return run;
	};

	const space = {repo, key: KEY};
	const context = {
		backend: backendName,
		mainRepoRoot: () => main,
		worktreePath: async () => worktree,
		stateDb: daos.dbPath,
		states: daos.spaceState,
	} as const;

	/** Opens the space on its first agent, at work on `prompt`. */
	const open = async (prompt: string) => {
		const launch = resolveSpaceLaunch(
			KEY,
			undefined,
			config.current().load,
			storedLaunchOf(KEY, daos),
			repo,
		);
		assert.ok(launch.kind === 'launch', JSON.stringify(launch));
		const {agent} = launch;
		const first = await runtime.ensureAgent(space, {
			kind: 'start',
			prepare: async () =>
				prepareAgentLaunch(
					space,
					{
						...agent,
						launch: {rules: false, ...agent.launch, prompt},
					},
					context,
				),
		});
		assert.ok(ensuredRunning(first), JSON.stringify(first));
		await runtime.ensureCompanion(space, {
			kind: 'start',
			prepare: async () =>
				prepareCompanionLaunch(space, {command: 'cat'}, context),
		});
		const opus = await nextRun(0, 'opus');
		return opus;
	};

	const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
		spawn(
			process.execPath,
			[path.join(projectRoot, 'source/cli.tsx'), ...args],
			{cwd: main, env: {...process.env, ...env}},
		);
	const cli = async (...args: string[]) => {
		const child = run(args);
		let text = '';
		const said = (chunk: unknown) => {
			text += String(chunk);
		};

		child.stdout.on('data', said);
		child.stderr.on('data', said);
		const [status] = (await once(child, 'close')) as [number | null];
		return {status, text};
	};

	const switchTo = async (profile: string, ...args: string[]) =>
		cli('switch-agent', KEY, '--agent-profile', profile, ...args);
	const recorded = () => daos.spaceState.read(KEY)?.agentProfile?.name;

	return {
		harness,
		bin,
		main,
		worktree,
		script,
		git,
		plan,
		repo,
		daos,
		config,
		runtime,
		runs,
		nextRun,
		space,
		context,
		open,
		run,
		cli,
		switchTo,
		recorded,
	};
}
