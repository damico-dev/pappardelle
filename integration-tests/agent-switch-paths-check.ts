// The other ways into an agent switch, with stub agents: an agent that asks for
// its own space to be switched in the middle of its turn, and idow opening a
// closed space on another agent, from its command line to the new agent's
// handoff.
//
//   bun scripts/integration-tests.ts agent-switch-paths [--backend=rex]

import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import path from 'node:path';
import {isPidAlive} from '../source/file-lock.ts';
import {projectRoot, untilSeen} from './program-status-harness.ts';
import {KEY, withSwitchFixture} from './switch-agent-fixture.ts';

const OPENED = 'demo-2';
const source = (file: string) => path.join(projectRoot, 'source', file);

const CONFIG = {
	terminal: {app: 'none'},
	initialization_command: 'Paint the shed red',
};

await withSwitchFixture(CONFIG, async fixture => {
	const {harness, git, bin, main, script, daos, nextRun, cli, runtime, repo} =
		fixture;
	const opus = await fixture.open('Paint the shed red');
	process.kill(opus.pid, 'SIGUSR2');
	const sol = await nextRun(1, 'sol');
	assert.ok(sol.accepted);
	assert.ok(
		sol.handoff?.includes('The turn ends after the ask'),
		`its turn was cut short:\n${sol.handoff}`,
	);
	assert.ok(!isPidAlive(opus.pid));
	const [own] = daos.agentSwitches.list(KEY);
	assert.equal(own?.requestedBy, KEY);
	await untilSeen(
		() => daos.agentSwitches.list(KEY).at(-1)?.outcome?.kind,
		kind => kind === 'taken-up',
		'the switch is over',
		60_000,
	);
	console.log(
		'PASS a space that switches itself ends its turn first, and the new agent takes over',
	);

	const origin = path.join(harness.root, 'origin.git');
	git(main, 'init', '--quiet', '--bare', origin);
	git(main, 'remote', 'add', 'origin', origin);
	git(main, 'push', '--quiet', '-u', 'origin', 'main');
	git(main, 'remote', 'set-head', 'origin', 'main');
	script(
		'pappardelle-source',
		`entry=$1
case "$entry" in
--internal-state) shift; set -- '${source('state-cli.ts')}' "$@" ;;
--internal-runtime) shift; set -- '${source('runtime-cli.ts')}' "$@" ;;
--internal-status-monitor) shift; set -- '${source('program-status-monitor-cli.ts')}' "$@" ;;
--internal-codex-daemon) shift; set -- '${source('codex-daemon-cli.ts')}' "$@" ;;
*) set -- '${source('cli.tsx')}' "$@" ;;
esac
exec '${process.execPath}' --no-env-file --config=/dev/null "$@"`,
	);
	const idow = async (agentProfile: string) => {
		const child = spawn(
			path.join(projectRoot, 'scripts/idow'),
			['--agent-profile', agentProfile, '--issue-key', OPENED],
			{
				cwd: main,
				env: {
					...process.env,
					PAPPARDELLE_PROJECT_ROOT: main,
					PAPPARDELLE_REGISTER_SPACE: '1',
					PAPPARDELLE_EXECUTABLE: path.join(bin, 'pappardelle-source'),
				},
				stdio: ['ignore', 'pipe', 'pipe'],
			},
		);
		let text = '';
		const said = (chunk: unknown) => {
			text += String(chunk);
		};

		child.stdout.on('data', said);
		child.stderr.on('data', said);
		const [status] = (await once(child, 'close')) as [number | null];
		assert.equal(status, 0, text);
		return text;
	};

	await idow('opus');
	const first = await nextRun(2, 'opus');
	const closed = await cli('close', OPENED, '--yes');
	assert.equal(closed.status, 0, closed.text);
	await untilSeen(
		() => isPidAlive(first.pid),
		alive => !alive,
		'the closed space has no agent',
	);
	const said = await idow('neon');
	assert.match(said, /Switched from the agent it ran before to neon/);
	const neon = await nextRun(3, 'neon');
	assert.ok(neon.accepted);
	assert.ok(
		neon.handoff?.includes('opus did the first step'),
		`${neon.handoff}`,
	);
	assert.equal(daos.spaceState.read(OPENED)?.agentProfile?.name, 'neon');
	assert.equal(daos.registry.phase(OPENED).kind, 'phase');
	console.log(
		'PASS idow opens a closed space on another agent, which takes the handoff up',
	);
	await runtime.kill({repo, key: OPENED});
});
