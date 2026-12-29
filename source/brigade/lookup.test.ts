import fs, {type FSWatcher} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {fileConfigSource, openConfig} from '../config-repository.ts';
import type {WatchDeps} from '../config-watch.ts';
import {lookUpBrigade} from './lookup.ts';

/** A home of its own, a PATH of one directory, and what puts a program somewhere. */
function machine() {
	const home = tempDir('pappardelle-home-');
	const bin = path.join(home, 'bin');
	const install = (name: string, dir = bin): string => {
		fs.mkdirSync(dir, {recursive: true});
		const file = path.join(dir, name);
		fs.writeFileSync(file, '#!/bin/sh\n', {mode: 0o755});
		return file;
	};
	return {home, bin, install, env: {HOME: home, PATH: bin}};
}

test('brigade is found where mise puts it, though the PATH lacks it', async () => {
	const {home, install, env} = machine();
	const shim = install('brigade', path.join(home, '.local/share/mise/shims'));
	const found = {kind: 'installed', path: shim} as const;
	expect(await lookUpBrigade(env)).toStrictEqual(found);
	expect(
		await lookUpBrigade({...env, MISE_DATA_DIR: '', XDG_DATA_HOME: ''}),
	).toStrictEqual(found);
});

test("brigade is missing only by the user's own PATH, one that has pappardelle", async () => {
	const {bin, install, env} = machine();
	fs.mkdirSync(path.join(bin, 'brigade'), {recursive: true});
	expect(await lookUpBrigade(env)).toStrictEqual({kind: 'unknown'});
	install('pappardelle');
	expect(await lookUpBrigade(env)).toStrictEqual({kind: 'missing'});
});

const LAYER = 'version: 1\nprofiles: {}\nteam_prefix: ABC\n';

/** A watching repository over a real config file, polled by hand. */
async function watched(content: string) {
	const user = machine();
	user.install('pappardelle');
	const projectDir = tempDir('pappardelle-project-');
	const file = path.join(projectDir, '.pappardelle.yml');
	fs.writeFileSync(file, content);
	let poll = () => {};
	const watchDeps: WatchDeps = {
		timers: {
			setTimeout: () => undefined,
			clearTimeout() {},
			setInterval(callback) {
				poll = callback;
				return undefined;
			},
			clearInterval() {},
		},
		watchDirectory: () => ({close() {}, on() {}}) as unknown as FSWatcher,
	};
	const repository = await openConfig(
		fileConfigSource({
			paths: {projectDir, homeConfigDir: user.home},
			watchDeps,
			env: user.env,
		}),
	);
	return {...user, repository, file, poll: () => poll()};
}

test('installing brigade clears its config error, and removing it keeps the last good config', async () => {
	const {repository, install, poll} = await watched(
		`${LAYER}brigade: {enabled: true}\n`,
	);
	const errors = () => {
		const {load} = repository.current();
		return load.kind === 'invalid'
			? load.errors.map(({path, file}) => [path.join('.'), file])
			: load.kind;
	};
	expect(errors()).toStrictEqual([['brigade.enabled', '.pappardelle.yml']]);

	const changed = async (change: () => void) => {
		const next = new Promise<void>(resolve => {
			const stop = repository.observe(() => {
				stop();
				resolve();
			});
		});
		change();
		poll();
		await next;
	};
	repository.watch();
	teardown(() => repository.close());
	// A download is no program until it is made executable, which leaves its
	// size and modification time as they were.
	const installed = install('brigade');
	fs.chmodSync(installed, 0o644);
	poll();
	await changed(() => {
		fs.chmodSync(installed, 0o755);
	});
	expect(errors()).toBe('valid');

	await changed(() => {
		fs.rmSync(installed);
	});
	expect(errors()).toStrictEqual([['brigade.enabled', '.pappardelle.yml']]);
	expect(repository.current().config?.team_prefix).toBe('ABC');
});

test('with the switch off brigade is not looked for', async () => {
	const {repository, install} = await watched(
		`${LAYER}brigade: {enabled: false}\n`,
	);
	install('brigade');
	const {brigade, load} = await repository.refresh();
	expect(brigade).toStrictEqual({kind: 'unknown'});
	expect(load.kind).toBe('valid');
});
