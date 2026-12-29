// The box a whole evaluation run is in: its harness, tmux server, Pappardelle,
// panes, CLIs and graders. It starts from an empty filesystem, so what is not
// named here is not there: of the user's HOME the login of each CLI that is
// real in the run and the programs it needs, and none of the user's sockets.
// Its processes and its network are its own; the network reaches the internet,
// and neither this machine nor its local networks.
//
// Linux only: it is bubblewrap and pasta that make the box.

import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readlinkSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {userInfo} from 'node:os';
import path from 'node:path';
import type {HandoffCli} from '../../source/handoff.ts';

export type Box = {
	/** The HOME of whoever runs the evaluation. */
	userHome: string;
	/** What the box may write: the run's own directory, its HOME among it. */
	slot: string;
	/** HOME in the box. */
	home: string;
	/** Paths the run reads, such as this checkout and the CLIs. */
	readable: string[];
	/** The CLIs whose login it gets. */
	logins: HandoffCli[];
};

/**
 * A directory of the slot, made if missing. An earlier agent may have left a
 * link in its place, which would lead a mount or a write out of the slot.
 */
function plainDirectory(slot: string, ...names: string[]): string {
	let directory = slot;
	for (const name of names) {
		directory = path.join(directory, name);
		const found = lstatSync(directory, {throwIfNoEntry: false});
		if (found && !found.isDirectory()) rmSync(directory);
		if (!found?.isDirectory()) mkdirSync(directory);
	}

	return directory;
}

/**
 * Puts the slot's own entry, or nothing, over each entry of the login's
 * directory but `keep`. A file the CLI makes beside them would still be made in
 * the user's own directory, so `loginEntries` is read before and after.
 */
function masked(
	theirs: string,
	inBox: string,
	keep: ReadonlySet<string>,
	own: boolean,
): string[] {
	return readdirSync(theirs, {withFileTypes: true}).flatMap(entry => {
		// A link's target is not in the box, so it leads nowhere.
		if (keep.has(entry.name) || entry.isSymbolicLink()) return [];
		const target = path.join(inBox, entry.name);
		if (!own)
			return entry.isDirectory()
				? ['--tmpfs', target]
				: ['--ro-bind', '/dev/null', target];
		if (entry.isDirectory()) plainDirectory(inBox, entry.name);
		else {
			const found = lstatSync(target, {throwIfNoEntry: false});
			if (found && !found.isFile()) rmSync(target, {recursive: true});
			if (!found?.isFile()) writeFileSync(target, '', {flag: 'wx'});
		}

		return ['--bind', target, target];
	});
}

const CLAUDE_LOGIN = new Set([
	'.credentials.json',
	'.oauth_refresh.lock',
	'.oauth_refresh.lock.owner',
	'.storage-write.lock',
]);
const CODEX_LOGIN = new Set(['auth.json', 'auth.json.lock', 'auth.lock']);
const AGY_DIRECTORY = ['.gemini', 'antigravity-cli'];
const AGY_TOKEN = 'antigravity-oauth-token';

/** Where the box has Codex's own directory: CODEX_HOME links to its login. */
export const CODEX_LOGIN_DIR = '.codex-login';

/** The user's directory a login is in, for what is made in it. */
export const loginDirectory = (cli: HandoffCli, userHome: string): string =>
	path.join(
		userHome,
		...{claude: ['.claude'], codex: ['.codex'], agy: AGY_DIRECTORY}[cli],
	);

export const loginEntries = (cli: HandoffCli, userHome: string): string[] =>
	readdirSync(loginDirectory(cli, userHome)).toSorted();

/**
 * The login, usable where it is.
 * - Claude and Codex replace the file when they refresh it, which works only in
 *   the directory it is in
 * - agy's refresh gives no new login, so it reads the file and keeps what it
 *   got to itself
 */
function login(cli: HandoffCli, {userHome, slot, home}: Box): string[] {
	const theirs = loginDirectory(cli, userHome);
	const under = path.relative(slot, home).split(path.sep);
	switch (cli) {
		case 'claude': {
			const own = plainDirectory(slot, ...under, '.claude');
			return [
				'--bind',
				theirs,
				own,
				...masked(theirs, own, CLAUDE_LOGIN, true),
			];
		}

		case 'codex': {
			const inBox = plainDirectory(slot, ...under, CODEX_LOGIN_DIR);
			return [
				'--bind',
				theirs,
				inBox,
				...masked(theirs, inBox, CODEX_LOGIN, false),
			];
		}

		case 'agy': {
			const own = plainDirectory(slot, ...under, ...AGY_DIRECTORY);
			const token = path.join(own, AGY_TOKEN);
			rmSync(token, {recursive: true, force: true});
			return ['--ro-bind', path.join(theirs, AGY_TOKEN), token];
		}
	}
}

/** What pasta answers DNS at: the machine's own resolver is not in the box. */
const DNS = '169.254.1.1';

const PASTA = [
	'pasta',
	'--quiet',
	'--config-net',
	'--ipv4-only',
	'--no-map-gw',
	...['--tcp-ports', '--udp-ports', '--tcp-ns', '--udp-ns'].flatMap(ports => [
		ports,
		'none',
	]),
	'--dns-forward',
	DNS,
	'--',
];

/** Leaves one way out of the box's network, to the internet. */
const INTERNET_ONLY = `device=$(ip -4 route show default | awk '{for (i = 1; i < NF; i++) if ($i == "dev") {print $(i + 1); exit}}')
ip -4 route flush dev "$device" scope link
ip -4 route replace default via ${DNS} dev "$device" onlink
for net in 10.0.0.0/8 100.64.0.0/10 172.16.0.0/12 192.168.0.0/16; do
	ip -4 route add unreachable "$net"
done
exec "$@"`;

/** The words before the command to run in the box. */
export function boxed(box: Box): string[] {
	const {userHome, slot, home, readable, logins} = box;
	const {uid, gid} = userInfo();
	// Beside the slot, where no run can write.
	const resolver = path.join(path.dirname(slot), 'resolv.conf');
	writeFileSync(resolver, `nameserver ${DNS}\n`);
	return [
		...PASTA,
		'sh',
		'-ec',
		INTERNET_ONLY,
		'sh',
		'bwrap',
		'--unshare-user',
		'--uid',
		String(uid),
		'--gid',
		String(gid),
		'--unshare-pid',
		'--unshare-ipc',
		'--unshare-uts',
		'--unshare-cgroup',
		'--die-with-parent',
		'--new-session',
		'--cap-drop',
		'ALL',
		'--ro-bind',
		'/usr',
		'/usr',
		...['bin', 'sbin', 'lib', 'lib64'].flatMap(name =>
			lstatSync(`/${name}`, {throwIfNoEntry: false})?.isSymbolicLink()
				? ['--symlink', readlinkSync(`/${name}`), `/${name}`]
				: ['--ro-bind-try', `/${name}`, `/${name}`],
		),
		'--ro-bind',
		'/etc',
		'/etc',
		'--dev',
		'/dev',
		'--proc',
		'/proc',
		'--tmpfs',
		'/tmp',
		'--tmpfs',
		'/run',
		'--ro-bind',
		resolver,
		realpathSync('/etc/resolv.conf'),
		'--tmpfs',
		userHome,
		...readable.flatMap(file => ['--ro-bind', file, file]),
		'--bind',
		slot,
		slot,
		...logins.flatMap(cli => login(cli, box)),
		'--setenv',
		'HOME',
		home,
	];
}
