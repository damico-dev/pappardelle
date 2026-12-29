// The box an evaluation run starts a real CLI in. The CLI has the chef's login,
// where it is, and nothing else of the chef's HOME: the HOME it sees is the
// slot's own, so its settings, trust, hooks, plugins and conversations are too.
// The rest of the machine is read-only, and the sockets of the chef's tmux,
// Rex, Pappardelle and session bus are not there.
//
// Linux only: it is bubblewrap that makes the box.

import {mkdirSync, readdirSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import type {HandoffCli} from '../../source/handoff.ts';

export type BoxPlace = {
	/** The chef's HOME, hidden but for the login and `readable`. */
	userHome: string;
	/** What the box may write: the slot, its HOME among it. */
	slot: string;
	/** HOME in the box. */
	home: string;
	/** Paths under the chef's HOME the run needs: the CLI, Bun, this checkout. */
	readable: string[];
	/** The private directory of the run's own tmux server. */
	tmuxDir: string | null;
};

/**
 * Hides each entry of the login's directory but `keep`, in the box. A file
 * the CLI makes beside them would still be made in the chef's own directory,
 * so `loginEntries` is read before and after.
 */
function masked(
	directory: string,
	inBox: string,
	keep: ReadonlySet<string>,
	own: string | null,
): string[] {
	return readdirSync(directory, {withFileTypes: true}).flatMap(entry => {
		// A link's target is under the hidden HOME, so it leads nowhere.
		if (keep.has(entry.name) || entry.isSymbolicLink()) return [];
		const target = path.join(inBox, entry.name);
		if (own === null)
			return entry.isDirectory()
				? ['--tmpfs', target]
				: ['--ro-bind', '/dev/null', target];
		const mine = path.join(own, entry.name);
		if (entry.isDirectory()) mkdirSync(mine, {recursive: true});
		else writeFileSync(mine, '', {flag: 'a'});
		return ['--bind', mine, target];
	});
}

/**
 * What a whole run starts under, its boxes in it: they see no process but the
 * run's own, and all of them end with it. One namespace for the run, since the
 * hooks and Pappardelle's locks compare pids.
 */
export const OWN_PROCESSES = [
	'bwrap',
	'--unshare-pid',
	'--die-with-parent',
	'--dev-bind',
	'/',
	'/',
	'--proc',
	'/proc',
];

const CLAUDE_LOGIN = new Set([
	'.credentials.json',
	'.oauth_refresh.lock',
	'.oauth_refresh.lock.owner',
	'.storage-write.lock',
]);
const CODEX_LOGIN = new Set(['auth.json', 'auth.json.lock', 'auth.lock']);
const AGY_LOGIN = '.gemini/antigravity-cli/antigravity-oauth-token';

/** Where the box has Codex's own directory: CODEX_HOME links to its login. */
export const CODEX_LOGIN_DIR = '.codex-login';

/** The directories of the chef's a login is in, for what is made in them. */
export const loginDirectory = (cli: HandoffCli, userHome: string): string =>
	path.join(
		userHome,
		{claude: '.claude', codex: '.codex', agy: path.dirname(AGY_LOGIN)}[cli],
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
function login(cli: HandoffCli, {userHome, home}: BoxPlace): string[] {
	const theirs = loginDirectory(cli, userHome);
	switch (cli) {
		case 'claude': {
			const own = path.join(home, '.claude');
			mkdirSync(own, {recursive: true});
			return ['--bind', theirs, own, ...masked(theirs, own, CLAUDE_LOGIN, own)];
		}

		case 'codex': {
			const inBox = path.join(home, CODEX_LOGIN_DIR);
			mkdirSync(inBox, {recursive: true});
			return [
				'--bind',
				theirs,
				inBox,
				...masked(theirs, inBox, CODEX_LOGIN, null),
			];
		}

		case 'agy': {
			const token = path.join(home, AGY_LOGIN);
			mkdirSync(path.dirname(token), {recursive: true});
			return ['--ro-bind', path.join(userHome, AGY_LOGIN), token];
		}
	}
}

/** The words before the command to run in the box. */
export function boxed(cli: HandoffCli, place: BoxPlace): string[] {
	const {userHome, slot, readable, tmuxDir} = place;
	return [
		'bwrap',
		'--die-with-parent',
		'--ro-bind',
		'/',
		'/',
		'--dev-bind',
		'/dev',
		'/dev',
		'--tmpfs',
		'/tmp',
		'--tmpfs',
		'/run/user',
		'--tmpfs',
		userHome,
		...readable.flatMap(file => ['--ro-bind', file, file]),
		'--bind',
		slot,
		slot,
		...(tmuxDir === null ? [] : ['--bind', tmuxDir, tmuxDir]),
		...login(cli, place),
	];
}
