import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	capacityReport,
	READ_AT,
	SESSION_RESET,
} from '../../test/helpers/brigade-reports.ts';
import {
	fakeBrigade,
	type FakeBrigade,
} from '../../test/helpers/fake-brigade.ts';
import {stopPids} from '../../test/helpers/processes.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {until} from '../../test/helpers/wait.ts';
import {isPidAlive} from '../file-lock.ts';
import {brigadeCli, openBrigade} from './cli.ts';

const opened = (fake: FakeBrigade, enabled = true) =>
	openBrigade(
		{
			roster: {kind: enabled ? 'none' : 'off'},
			brigade: {kind: 'installed', path: fake.path},
		},
		process.env,
	);

test('reads the accounts and the agents without a refresh', async () => {
	const fake = fakeBrigade({
		capacity: capacityReport({
			codex: {
				state: 'limited',
				limit: {
					since: READ_AT,
					quota: {name: 'codex', window: {minutes: 300}},
					until: SESSION_RESET,
				},
				agents: [
					{
						name: 'sol',
						model: 'gpt-6.2-sol',
						state: 'limited',
						limit: {
							since: READ_AT,
							quota: {name: 'codex', window: {minutes: 300}},
							until: SESSION_RESET,
						},
					},
				],
				other_limits: [
					{
						state: 'probing',
						limit: {
							model: 'gpt-6.1-luna',
							since: READ_AT,
							message: 'slow down',
							probe: 'sol-000001',
						},
					},
				],
			},
		}),
	});
	const outcome = await opened(fake).capacity();
	if (outcome.kind !== 'read') throw new Error(JSON.stringify(outcome));
	expect(outcome.reading.accounts[1]).toMatchObject({
		name: 'codex',
		quotasReadAt: READ_AT * 1000,
		limits: [
			{
				model: null,
				cause: {kind: 'quota', name: 'codex', windowMinutes: 300},
				lifts: {kind: 'at', at: SESSION_RESET * 1000},
			},
			{
				model: 'gpt-6.1-luna',
				cause: {kind: 'message', text: 'slow down'},
				lifts: {kind: 'probe', run: 'sol-000001'},
			},
		],
	});
	expect(
		fake
			.calls()
			.map(({args}) => args)
			.sort(),
	).toStrictEqual(['agents --json', 'capacity --json']);
});

test('a refresh passes on what it could not read', async () => {
	const failure = {account: 'agy', what: 'usage', message: 'timed out'};
	const fake = fakeBrigade({
		capacity: {...capacityReport(), refresh_failures: [failure]},
	});
	const outcome = await opened(fake).capacity({refresh: true});
	expect(outcome).toMatchObject({
		kind: 'read',
		reading: {refreshFailures: [{account: 'agy', message: 'timed out'}]},
	});
	expect(fake.calls().map(({args}) => args)).toContain(
		'capacity --refresh --json',
	);
});

test('runs away from the space it was asked in', async () => {
	const fake = fakeBrigade();
	await brigadeCli(fake.path, {
		PATH: process.env['PATH'],
		PAPPARDELLE_SPACE: 'STA-1',
		PAPPARDELLE_REPO: 'repo',
		PAPPARDELLE_MAIN_REPO_ROOT: '/repo',
		TMUX_PANE: '%1',
		REX_BLOCK: 'block',
		LANG: 'C',
	}).capacity({refresh: true});
	const calls = fake.calls();
	expect(calls).toHaveLength(2);
	for (const {cwd, env} of calls) {
		expect(cwd).toBe('/');
		expect(
			Object.keys(env).filter(name => /^(?:PAPPARDELLE|TMUX|REX)/.test(name)),
		).toStrictEqual([]);
		expect(env['LANG']).toBe('C');
	}
});

test('a refresh that fails asks brigade nothing more', async () => {
	const fake = fakeBrigade({capacity: 'No accounts'});
	const outcome = await opened(fake).capacity({refresh: true});
	expect(outcome.kind).toBe('unreadable');
	expect(fake.calls().map(({args}) => args)).toStrictEqual([
		'capacity --refresh --json',
	]);
});

test('the agents are read in what a slow refresh left of its time', async () => {
	const fake = fakeBrigade({
		body: `[ "$1" = agents ] && exec sleep 5
sleep 0.4
cat "$(dirname "$0")/brigade-capacity.json"`,
	});
	const from = Date.now();
	const outcome = await brigadeCli(fake.path, process.env, {
		refreshTimeoutMs: 800,
	}).capacity({refresh: true});
	expect(outcome).toMatchObject({kind: 'unreadable', timedOut: true});
	expect(Date.now() - from).toBeLessThan(2500);
});

test('with the switch off nothing is started', async () => {
	const fake = fakeBrigade();
	const brigade = opened(fake, false);
	expect(await brigade.capacity({refresh: true})).toStrictEqual({kind: 'off'});
	expect(await brigade.activeRuns()).toStrictEqual({kind: 'off'});
	expect(fake.calls()).toStrictEqual([]);
});

test('a brigade gone since it was looked up is not installed', async () => {
	expect(
		await brigadeCli('/nowhere/brigade', process.env).activeRuns(),
	).toStrictEqual({kind: 'not-installed'});
});

test('a failure, a hang and output of another shape are unreadable', async () => {
	const reason = async (fake: FakeBrigade) => {
		const outcome = await brigadeCli(fake.path, process.env, {
			readTimeoutMs: 1000,
		}).capacity();
		return outcome.kind === 'unreadable' ? outcome.reason : outcome;
	};
	expect(
		await reason(fakeBrigade({body: 'echo "bad roster" >&2; exit 1'})),
	).toBe('brigade capacity --json: bad roster');
	expect(await reason(fakeBrigade({body: 'exec sleep 30'}))).toBe(
		'brigade capacity --json: timed out',
	);
	expect(await reason(fakeBrigade({capacity: 'No accounts'}))).toStartWith(
		'brigade capacity --json printed no JSON',
	);
	expect(await reason(fakeBrigade({capacity: {accounts: [{}]}}))).toStartWith(
		"brigade capacity --json printed JSON Pappardelle can't read: accounts.0.account",
	);
});

test('a brigade ended at its timeout has time to stop the harness it started', async () => {
	const harness = path.join(tempDir('pappardelle-harness-'), 'pid');
	const fake = fakeBrigade({
		body: `trap 'sleep 0.4; kill -9 "$(cat "${harness}")"; exit 143' TERM
perl -e 'setpgrp(0, 0); exec "sleep", "60"' &
echo $! > "${harness}"
wait`,
	});
	const outcome = await brigadeCli(fake.path, process.env, {
		readTimeoutMs: 1000,
	}).activeRuns();
	expect(outcome.kind).toBe('unreadable');
	const pid = Number(fs.readFileSync(harness, 'utf8'));
	teardown(async () => stopPids([pid], 0));
	await until(() => !isPidAlive(pid), {what: 'the harness to end'});
});

test('lists only the runs going, wherever they run', async () => {
	const run = {
		id: 'sol-000001',
		agent: 'sol',
		account: 'codex',
		state: 'running',
		started_at: READ_AT,
		cwd: '/brigade/worktrees/sol-000001',
	};
	const fake = fakeBrigade({
		runs: [
			{...run, started_in: '/repo/STA-1'},
			{...run, id: 'sol-000002', state: 'waiting'},
			{...run, id: 'sol-000003', state: 'done'},
		],
	});
	expect(await opened(fake).activeRuns()).toStrictEqual({
		kind: 'read',
		reading: [
			{
				id: 'sol-000001',
				agent: 'sol',
				account: 'codex',
				state: 'running',
				cwd: run.cwd,
				startedAt: READ_AT * 1000,
				startedIn: '/repo/STA-1',
			},
			{
				id: 'sol-000002',
				agent: 'sol',
				account: 'codex',
				state: 'waiting',
				cwd: run.cwd,
				startedAt: READ_AT * 1000,
				startedIn: null,
			},
		],
	});
});

test('only a brigade that refuses the command itself has no open; one that fails may have it', async () => {
	const canOpen = async (fake: FakeBrigade) =>
		brigadeCli(fake.path, process.env).canOpen();
	expect(await canOpen(fakeBrigade())).toBe('yes');
	expect(
		await canOpen(
			fakeBrigade({
				body: `echo "error: unrecognized subcommand 'open'" >&2; exit 2`,
			}),
		),
	).toBe('no');
	expect(
		await canOpen(
			fakeBrigade({body: 'echo "brigade: bad roster" >&2; exit 1'}),
		),
	).toBe('unknown');
});
