// One space of a checkout as the agent-switch checks and the evaluation use it:
// recorded in a harness's own state, on tmux or on a Rex server of its own,
// with the commands run through the real CLI.

import assert from 'node:assert/strict';
import {
	type ChildProcessWithoutNullStreams,
	execFileSync,
	spawn,
} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {once} from 'node:events';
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
import {type StatusHarness, untilSeen} from './program-status-harness.ts';
import {projectRoot} from './source-binary.ts';

export const backendName = process.argv.includes('--backend=rex')
	? 'rex'
	: 'tmux';

/** Waits for `child` to end, with what it printed. */
export async function outputOf(
	child: ChildProcessWithoutNullStreams,
): Promise<{status: number | null; text: string}> {
	let text = '';
	const said = (chunk: unknown) => {
		text += String(chunk);
	};

	child.stdout.on('data', said);
	child.stderr.on('data', said);
	const [status] = (await once(child, 'close')) as [number | null];
	return {status, text};
}

export type SwitchSpace = Awaited<ReturnType<typeof switchSpace>>;

/** Starts a Rex server of the harness's own, when the run is on Rex. */
export async function startBackend(harness: StatusHarness): Promise<void> {
	process.env['PAPPARDELLE_BACKEND'] = backendName;
	if (backendName !== 'rex') return;
	const socket = path.join(harness.root, 'rex.sock');
	const pidFile = path.join(harness.root, 'rex.pid');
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

export function stopBackend(harness: StatusHarness): void {
	const pidFile = path.join(harness.root, 'rex.pid');
	if (existsSync(pidFile)) process.kill(Number(readFileSync(pidFile, 'utf8')));
}

/** Records `key` as an open space of the checkout at `main`. */
export async function switchSpace({
	harness,
	main,
	worktree,
	key,
}: {
	harness: StatusHarness;
	main: string;
	worktree: string;
	key: string;
}) {
	process.chdir(main);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	await prepareStateDb({stateDir: harness.stateDir});
	const daos = createStateDaos({repo, stateDir: harness.stateDir});
	await daos.spaceIdentities.record(
		newSpaceIdentity({
			repo,
			key,
			worktreePath: worktree,
			socket: harness.socket,
		}),
	);
	await daos.registry.add(key);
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
	const space = {repo, key};
	const context = {
		backend: backendName,
		mainRepoRoot: () => main,
		worktreePath: async () => worktree,
		stateDb: daos.dbPath,
		states: daos.spaceState,
	} as const;

	/** Opens the space with its companion, its agent at work on `prompt`. */
	const open = async (prompt: string) => {
		const launch = resolveSpaceLaunch(
			key,
			undefined,
			config.current().load,
			storedLaunchOf(key, daos),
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
	};

	const run = (args: string[], env: NodeJS.ProcessEnv = {}) =>
		spawn(
			process.execPath,
			[path.join(projectRoot, 'source/cli.tsx'), ...args],
			{cwd: main, env: {...process.env, ...env}},
		);
	const cli = async (...args: string[]) => {
		return outputOf(run(args));
	};

	const switchTo = async (profile: string, ...args: string[]) =>
		cli('switch-agent', key, '--agent-profile', profile, ...args);
	const recorded = () => daos.spaceState.read(key)?.agentProfile?.name;
	return {
		repo,
		daos,
		config,
		runtime,
		space,
		context,
		open,
		run,
		cli,
		switchTo,
		recorded,
	};
}
