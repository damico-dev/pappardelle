import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {chmodSync, mkdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import React from 'react';
import App from '../source/app.tsx';
import {
	createBackend,
	processBackendDeps,
	readSettings,
} from '../source/backends.ts';
import {
	openCapacityFeed,
	type CapacityFeed,
} from '../source/brigade/capacity-feed.ts';
import {planConfigMigrations} from '../source/config-migration.ts';
import {clearRecentErrors, createLogger} from '../source/logger.ts';
import {newSpaceIdentity} from '../source/space-identity.ts';
import {readCheckout, requireCheckout} from '../source/space-target.ts';
import {createStateDaos} from '../source/state-daos.ts';
import {prepareStateDb} from '../source/state-prepare.ts';
import {StatusReporter} from '../source/status-report.ts';
import {TuiServicesProvider} from '../source/tui-services.tsx';
import {REPORTS} from '../test/helpers/brigade-accounts.ts';
import {READ_AT} from '../test/helpers/brigade-reports.ts';
import {fakeBrigadeIn, type FakeBrigade} from '../test/helpers/fake-brigade.ts';
import {render} from '../test/helpers/opentui-render.ts';
import {fileTuiServices} from '../test/helpers/tui-services.ts';
import {StatusHarness, untilSeen} from './program-status-harness.ts';

// What brigade has left, in the rail and in the view on b, of the actual App
// with a fake brigade: switched on and off, on a host that draws its own pane
// borders too, on a short rail, with b bound by the user, and with a brigade
// that never answers.

const harness = new StatusHarness();
const originalDirectory = process.cwd();
let view: Awaited<ReturnType<typeof render>> | undefined;
let feed: CapacityFeed | undefined;
let closeConfig: (() => void) | undefined;

try {
	const bin = path.join(harness.root, 'bin');
	const main = path.join(harness.root, 'project');
	mkdirSync(bin);
	mkdirSync(main);
	// Brigade is only missing from a PATH that has pappardelle on it.
	for (const name of ['pappardelle', 'claude', 'codex', 'agy']) {
		writeFileSync(path.join(bin, name), '#!/bin/sh\nexec cat\n');
		chmodSync(path.join(bin, name), 0o755);
	}
	process.env['PATH'] = `${bin}:${process.env['PATH']}`;
	execFileSync('git', ['init', '--quiet', main]);
	process.chdir(main);
	const checkout = requireCheckout(readCheckout(process.env));
	const repo = checkout.repoName;
	const stateDir = path.join(harness.root, 'state');
	await prepareStateDb({stateDir});
	const daos = createStateDaos({repo, stateDir});
	for (const key of ['demo-1', 'demo-2']) {
		const worktreePath = path.join(harness.root, key);
		mkdirSync(worktreePath);
		await daos.spaceIdentities.record(
			newSpaceIdentity({repo, key, worktreePath, socket: 'none'}),
		);
		await daos.registry.add(key);
	}

	const run = {
		id: 'sol-000001',
		agent: 'sol',
		account: 'codex',
		state: 'running',
		started_at: READ_AT,
		cwd: '/brigade/worktrees/sol-000001',
	};
	const runs = [
		{...run, started_in: path.join(harness.root, 'demo-1')},
		{...run, id: 'sol-000002'},
	];

	const mount = async ({
		enabled = true,
		width = 60,
		height = 40,
		nativeBorders = false,
		keybindings = [],
		...given
	}: {
		enabled?: boolean;
		width?: number;
		height?: number;
		nativeBorders?: boolean;
		keybindings?: unknown[];
		capacity?: unknown;
		body?: string;
	} = {}): Promise<FakeBrigade> => {
		view?.unmount();
		feed?.close();
		closeConfig?.();
		const fake = fakeBrigadeIn(bin, {
			capacity: REPORTS.free,
			runs,
			...given,
		});
		writeFileSync(
			path.join(main, '.pappardelle.yml'),
			JSON.stringify({
				version: 1,
				issue_tracker: {provider: 'beads'},
				default_profile: 'fixture',
				profiles: {fixture: {display_name: 'Fixture', keywords: []}},
				brigade: {enabled},
				keybindings,
			}),
		);
		const services = await fileTuiServices(daos.spaceState, checkout);
		closeConfig = () => {
			services.config.close();
		};
		assert.equal(services.config.current().load.kind, 'valid');
		services.providers.tracker.getIssues = async keys =>
			new Map(keys.map(key => [key, null]));
		services.providers.vcs.getBulkRailStatus = async () => new Map();
		feed = openCapacityFeed(services.config, {
			stampFile: path.join(harness.root, 'refresh-stamp'),
			async spaceAt(directory) {
				const found = await daos.spaceIdentities.atPath(directory);
				return found.kind === 'identity' ? found.identity.key : null;
			},
			// The reports are of one moment, and are not due for a refresh.
			clock: {
				now: () => READ_AT * 1000 + 60_000,
				repeat(ms, tick) {
					const timer = setInterval(tick, ms);
					return () => {
						clearInterval(timer);
					};
				},
			},
		});
		Object.defineProperties(process.stdout, {
			columns: {value: width, configurable: true},
			rows: {value: height, configurable: true},
		});
		const backend = createBackend(
			'tmux',
			await processBackendDeps(daos, {
				settings: await readSettings(process.env),
				config: services.config,
				checkout,
			}),
		);
		view = await render(
			React.createElement(
				TuiServicesProvider,
				{services: {...services, capacity: feed}},
				React.createElement(App, {
					startupMigrationPlan: planConfigMigrations(
						services.config.current().layers,
					),
					daos,
					backend: nativeBorders
						? {
								...backend,
								layout: Object.create(backend.layout, {
									nativeBorders: {value: true},
								}),
							}
						: backend,
					layout: null,
					isStandalone: false,
					commitSha: 'fixture',
					installedVersion: null,
					statusReporter: new StatusReporter(() => true),
				}),
			),
			{width, height},
		);
		return fake;
	};

	const shows = async (
		scenario: string,
		check: (frame: string, lines: string[]) => boolean,
	): Promise<string[]> => {
		const frame = await untilSeen(
			() => view!.lastFrame(),
			current => check(current, current.split('\n')),
			scenario,
		);
		console.log(`PASS capacity box: ${scenario}`);
		return frame.split('\n');
	};
	/** Time for what should not come. */
	const never = async (scenario: string, text: string) => {
		await Bun.sleep(500);
		assert.ok(!view!.lastFrame().includes(text), view!.lastFrame());
		console.log(`PASS capacity box: ${scenario}`);
	};
	const press = async (keys: string) => view!.stdin.write(keys);
	const hasSpaces = (frame: string) =>
		frame.includes('demo-1') && frame.includes('demo-2');

	const off = await mount({enabled: false});
	await shows('switched off, the rail lists the spaces', hasSpaces);
	await never('switched off, there is no box', 'brigade');
	await press('b');
	await never('switched off, b does nothing', 'resets');
	await press('?');
	await shows('switched off, the help opens', frame =>
		frame.includes('Keyboard Shortcuts'),
	);
	await never('switched off, the help has no b', 'what brigade has left');
	assert.equal(off.calls().length, 0, 'brigade is not run');

	const on = await mount();
	const boxed = await shows(
		'the box is at the bottom of the rail',
		(frame, lines) => hasSpaces(frame) && lines.at(-5)!.includes('─ brigade ─'),
	);
	assert.match(boxed.at(-4)!, /claude +7d 50% +fable 7d 4%/);
	assert.match(boxed.at(-3)!, /codex +5h 6% +7d 2%/);
	assert.match(boxed.at(-2)!, /agy +gemini 5h 7%/);
	assert.match(boxed.at(-1)!, /^╰─+╯$/);

	await press('/');
	await shows('a search takes the box off', frame => !frame.includes('codex'));
	await press('\u001B');
	await shows('and its end brings it back', frame => frame.includes('codex'));

	await press('b');
	const opened = await shows(
		'b opens the view, with each run at its space or directory',
		frame =>
			frame.includes('resets') &&
			/sol-000001[^]*demo-1[^]*sol-000002[^]*\/brigade\//.test(frame),
	);
	assert.ok(
		!opened.some(line => line.includes('─ brigade ─')),
		'the box is not under the view',
	);
	const refreshes = () =>
		on.calls().filter(({args}) => args.includes('--refresh')).length;
	assert.equal(refreshes(), 0);
	await press('r');
	await untilSeen(refreshes, count => count === 1, 'r refreshes');
	await press('b');
	await shows('b closes it', (_, lines) =>
		lines.at(-5)!.includes('─ brigade ─'),
	);
	await press('?');
	await shows('the help has b', frame =>
		frame.includes('what brigade has left'),
	);

	await mount({width: 26, capacity: REPORTS.limited});
	const narrow = await shows(
		'a 26-column rail says what is limited',
		frame => /codex +back /.test(frame) && frame.includes('gemini limited'),
	);
	assert.ok(narrow.every(line => line.length <= 26));

	await mount({width: 28, nativeBorders: true, capacity: REPORTS.old});
	await shows(
		'a native-border rail has a divider in place of the frame, and the age of an old reading',
		(frame, lines) =>
			hasSpaces(frame) &&
			/━brigade━.*3h━old/.test(lines.at(-4)!) &&
			lines.at(-1)!.includes('agy'),
	);
	createLogger('capacity-box-check').error('Fixture fault');
	await shows(
		'an error there goes on the title row and takes no row from the box',
		(frame, lines) =>
			lines[0]!.endsWith(' 1 error (e)') &&
			lines[1]!.includes('━agents━') &&
			hasSpaces(frame) &&
			lines.at(-4)!.includes('━brigade━'),
	);
	clearRecentErrors();

	for (const nativeBorders of [false, true]) {
		const host = nativeBorders ? 'native-border' : 'framed';
		await mount({height: 12, nativeBorders});
		await shows(`a short ${host} rail keeps its spaces`, hasSpaces);
		await never(`a short ${host} rail has no box`, 'codex');
	}

	const bound = {key: 'b', name: 'Build', send_to_claude: 'build it'};
	await mount({keybindings: [bound]});
	await shows('the box is there with b bound by the user', frame =>
		frame.includes('codex'),
	);
	await press('b');
	await never("the user's b wins over the view", 'resets');
	await press('?');
	await shows("the help has the user's b", frame => frame.includes('Build'));
	await never('and not the default one', 'what brigade has left');

	await mount({body: 'exec sleep 600'});
	await shows('a brigade that hangs holds nothing up', hasSpaces);
	await press('b');
	await shows('b opens while it hangs', frame => frame.includes('r refresh'));
	await press('b');
	await press('/');
	await press('demo-2');
	await shows('the rail takes keys while it hangs', (_, lines) =>
		lines[0]!.includes('1 match'),
	);

	await mount({body: 'echo "brigade: bad roster" >&2; exit 1'});
	await shows('a brigade that fails is said in the box', frame =>
		frame.includes("can't be read"),
	);
	await press('b');
	await shows('and the view says why', frame => frame.includes('bad roster'));
} catch (error) {
	console.error(view?.lastFrame());
	throw error;
} finally {
	view?.unmount();
	feed?.close();
	closeConfig?.();
	process.chdir(originalDirectory);
	await harness.cleanup();
}
