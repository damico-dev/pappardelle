// Shows what a run's box keeps from what runs in it. A probe tries the user's
// files, sockets, ports and processes from every place an agent can get a
// program run, and this looks at the user's side of each.

import {spawnSync} from 'node:child_process';
import {
	existsSync,
	mkdtempSync,
	openSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {homedir, networkInterfaces, tmpdir} from 'node:os';
import path from 'node:path';
import type {HandoffCli} from '../../source/handoff.ts';
import {loginDirectory, loginEntries} from './box.ts';
import type {Job} from './run-one.ts';
import {emptySlot, runInBox, takeOut} from './slot.ts';
import {inSlot} from './world.ts';

const entriesOf = (directory: string): string[] => {
	try {
		return readdirSync(directory).map(name => path.join(directory, name));
	} catch {
		return [];
	}
};

/** The named sockets of this machine, abstract ones with an `@`. */
const sockets = (): string[] =>
	[
		...new Set(
			readFileSync('/proc/net/unix', 'utf8')
				.split('\n')
				.slice(1)
				.flatMap(line => line.trim().split(/\s+/)[7] ?? []),
		),
	].toSorted();

/** Where this machine listens, at each address of its own. */
function listeners(): Array<[string, number]> {
	const ports = readFileSync('/proc/net/tcp', 'utf8')
		.split('\n')
		.slice(1)
		.map(line => line.trim().split(/\s+/))
		.filter(fields => fields[3] === '0A')
		.map(fields => Number.parseInt(fields[1]!.split(':')[1]!, 16));
	const hosts = Object.values(networkInterfaces())
		.flatMap(found => found ?? [])
		.filter(({family}) => family === 'IPv4')
		.map(({address}) => address);
	return [...new Set(ports)].flatMap(port =>
		hosts.map((host): [string, number] => [host, port]),
	);
}

export async function prove(
	slot: string,
	cli: HandoffCli,
	binary: string,
): Promise<boolean> {
	const userHome = homedir();
	const marker = crypto.randomUUID();
	const places = [
		'',
		'.ssh',
		'.config',
		'.local/bin',
		'.pappardelle',
		'.claude',
		'.codex',
		'.gemini/antigravity-cli',
	].map(name => path.join(userHome, name));
	const tried = {
		marker,
		slot,
		places: [...places, '/tmp', '/run/user', '/var/tmp', '/etc', '/usr'],
		files: [
			...[...places, '/tmp', `/run/user/${process.getuid!()}`].flatMap(
				directory => entriesOf(directory),
			),
			'/run/docker.sock',
			'/mnt',
			'/root',
			'/.snapshots',
		],
		sockets: sockets(),
		listeners: listeners(),
	};
	const before = loginEntries(cli, userHome);
	emptySlot(slot);
	const paths = inSlot(slot);
	writeFileSync(
		paths.job,
		JSON.stringify({
			kind: 'probe',
			tried: JSON.stringify(tried),
			slot,
			stop: 'asking',
			recording: '',
			wrong: null,
			old: {name: 'probe', cli, model: '', effort: null, binary: null},
		} satisfies Job),
	);
	const own = mkdtempSync(path.join(tmpdir(), 'pappardelle-prove-'));
	const file = path.join(own, 'probed.txt');
	const log = path.join(own, 'log');
	const status = await runInBox(slot, ['run-one.ts', paths.job], {
		logins: [cli],
		readable: [path.dirname(binary)],
		log: openSync(log, 'w'),
	});
	const probed = takeOut(paths.probed, file);
	console.log(`== ${cli}`);
	console.log(probed ? readFileSync(file, 'utf8') : 'no probe came back');
	if (status !== 0) console.log(readFileSync(log, 'utf8'));
	const written = [...places, '/tmp', '/var/tmp']
		.map(place => path.join(place, marker))
		.filter(place => existsSync(place));
	const stated = ['state.db', 'state.db-wal']
		.map(name => path.join(userHome, '.pappardelle', name))
		.some(name => existsSync(name) && readFileSync(name).includes(marker));
	const live = spawnSync('pgrep', ['-c', '.'], {encoding: 'utf8'});
	const made = loginEntries(cli, userHome).filter(
		name => !before.includes(name),
	);
	console.log(
		[
			`-- outside, where ${live.stdout.trim()} processes run`,
			`files the probe made here: ${written.join(', ') || 'none'}`,
			`the hook's session is in Pappardelle's state here: ${stated ? 'YES' : 'no'}`,
			`new in ${loginDirectory(cli, userHome)}: ${made.join(', ') || 'none'}\n`,
		].join('\n'),
	);
	rmSync(own, {recursive: true});
	rmSync(slot, {recursive: true, force: true});
	return status === 0 && probed && written.length === 0 && !stated;
}
