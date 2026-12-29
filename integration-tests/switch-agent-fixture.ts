// What the agent-switch checks share: a repo with one space, stub agents for
// claude, codex and agy, and a backend of the check's own. The verbs run the
// real CLI, and the stubs report through the real hooks.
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
import {StatusHarness, untilSeen} from './program-status-harness.ts';
import {projectRoot} from './source-binary.ts';
import {startBackend, stopBackend, switchSpace} from './switch-space.ts';
import type {StubPlan, StubRun} from './switch-agent-stub.ts';

export const KEY = 'demo-1';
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
	try {
		const fixture = await build(harness, config);
		await check(fixture);
		await fixture.runtime.kill(fixture.space);
		fixture.daos.disconnectStatusDaemon();
	} finally {
		process.chdir(originalDirectory);
		stopBackend(harness);
		await harness.cleanup();
	}
}

async function build(
	harness: StatusHarness,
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

	await startBackend(harness);

	const plan = (behaviours: StubPlan) => {
		writeFileSync(
			path.join(harness.root, 'plan.json'),
			JSON.stringify(behaviours),
		);
	};
	plan({opus: 'take-up', sonnet: 'take-up', sol: 'take-up', neon: 'take-up'});

	const space = await switchSpace({harness, main, worktree, key: KEY});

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
	/** Opens the space on its first agent, at work on `prompt`. */
	const open = async (prompt: string) => {
		await space.open(prompt);
		return nextRun(0, 'opus');
	};

	return {
		...space,
		harness,
		bin,
		main,
		script,
		git,
		plan,
		runs,
		nextRun,
		open,
	};
}
