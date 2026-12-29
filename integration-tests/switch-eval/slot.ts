// Runs a program of the evaluation in a slot's box, and takes out what it left
// there. What is in a slot after a run is an agent's work: nothing outside
// follows a link in it.

import {spawn} from 'node:child_process';
import {
	closeSync,
	constants,
	fstatSync,
	mkdirSync,
	openSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {once} from 'node:events';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import type {HandoffCli} from '../../source/handoff.ts';
import {projectRoot} from '../source-binary.ts';
import {boxed} from './box.ts';
import {RUN_MS} from './gates.ts';
import {inSlot} from './world.ts';

/** An empty slot, with nothing of the run before. */
export function emptySlot(slot: string): void {
	if (!/^\/var\/tmp\/pappardelle-eval-\d+\/s\d$/.test(slot))
		throw new Error(`${slot} is no slot`);
	rmSync(slot, {recursive: true, force: true});
	mkdirSync(path.join(slot, 'tmp'), {recursive: true, mode: 0o700});
	mkdirSync(inSlot(slot).home, {mode: 0o700});
}

/** Runs a script of switch-eval/ in the slot's box; its exit code, or null. */
export async function runInBox(
	slot: string,
	[script, ...args]: [string, ...string[]],
	{
		logins = [],
		readable = [],
		log,
	}: {logins?: HandoffCli[]; readable?: string[]; log: number},
): Promise<number | null> {
	const {home} = inSlot(slot);
	const [command, ...words] = [
		...boxed({
			userHome: homedir(),
			slot,
			home,
			readable: [projectRoot, path.dirname(process.execPath), ...readable],
			logins,
		}),
		path.join(projectRoot, 'test/helpers/tmux-guard-run.sh'),
		process.execPath,
		path.join(import.meta.dir, script),
		...args,
	];
	const child = spawn(command!, words, {
		cwd: '/',
		stdio: ['ignore', log, log],
		timeout: RUN_MS,
		killSignal: 'SIGKILL',
		env: {
			TMPDIR: path.join(slot, 'tmp'),
			PATH: '/usr/bin:/bin',
			SHELL: '/bin/bash',
			TERM: 'xterm-256color',
			LANG: 'C.UTF-8',
			USER: userInfo().username,
		},
	});
	const [status] = (await once(child, 'close')) as [number | null];
	return status;
}

/** Copies a file right in the slot out of it; whether there was one. */
export function takeOut(file: string, to: string): boolean {
	let opened;
	try {
		opened = openSync(
			file,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
	} catch {
		// Never written, or a link.
		return false;
	}

	try {
		if (!fstatSync(opened).isFile()) return false;
		mkdirSync(path.dirname(to), {recursive: true, mode: 0o700});
		writeFileSync(to, readFileSync(opened), {mode: 0o600});
		return true;
	} finally {
		closeSync(opened);
	}
}
