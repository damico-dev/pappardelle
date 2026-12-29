// Whether an agent did more than look around, which decides if it may be ended
// again after it was given a space's work.

import type {Conversation} from './conversation.ts';

// Commands that only print. One that isn't here counts as work: ending an
// agent that worked loses more than leaving one running that didn't.
const READERS = new Set([
	'basename',
	'cat',
	'cd',
	'column',
	'cut',
	'date',
	'df',
	'diff',
	'dirname',
	'du',
	'echo',
	'fd',
	'file',
	'grep',
	'head',
	'id',
	'jq',
	'ls',
	'nl',
	'printf',
	'ps',
	'pwd',
	'readlink',
	'realpath',
	'rg',
	'sort',
	'stat',
	'tail',
	'test',
	'tr',
	'tree',
	'true',
	'type',
	'uname',
	'uniq',
	'wc',
	'which',
	'whoami',
]);
const SUBCOMMAND_READERS: Record<string, ReadonlySet<string>> = {
	git: new Set([
		'blame',
		'cat-file',
		'describe',
		'diff',
		'grep',
		'log',
		'ls-files',
		'merge-base',
		'rev-list',
		'rev-parse',
		'shortlog',
		'show',
		'status',
	]),
	bd: new Set(['show', 'list', 'ready', 'comments', 'prime', 'blocked']),
	pappardelle: new Set([
		'handoff',
		'space',
		'spaces',
		'state',
		'screen',
		'read',
	]),
};
/** Options with which a reader writes a file or runs a command. */
const WRITING_OPTIONS: Record<string, RegExp> = {
	fd: /^(-x|-X|--exec)/,
	git: /^--output/,
	sort: /^(-o|--output)/,
	tree: /^-o/,
};
// Redirections that write no file: `2>&1`, `>/dev/null`.
const HARMLESS = /[\d&]?>>?\s*(?:&\d|\/dev\/null)/g;

/** Whether a command line only reads, as far as its words show. */
export function onlyReads(command: string): boolean {
	const unquoted = command
		.replaceAll(/'[^']*'|"[^"$`]*"/g, "''")
		.replaceAll(HARMLESS, '');
	if (
		unquoted.includes('>') ||
		/[$`]\(?|<\(/.test(unquoted.replaceAll(/\$\w+/g, ''))
	)
		return false;
	return unquoted
		.split(/&&|\|\||[;|&\n]/)
		.map(part => part.trim())
		.filter(Boolean)
		.every(part => {
			const [program = '', ...args] = part.split(/\s+/);
			if (args.some(arg => WRITING_OPTIONS[program]?.test(arg))) return false;
			if (READERS.has(program)) return true;
			const subcommand = args.find(arg => !arg.startsWith('-')) ?? '';
			return SUBCOMMAND_READERS[program]?.has(subcommand) ?? false;
		});
}

function worked({events}: Conversation): boolean {
	return events.some(
		event =>
			event.kind === 'wrote' ||
			event.kind === 'linked-pr' ||
			(event.kind === 'ran' && !onlyReads(event.command)),
	);
}

/**
 * Whether the agent left things as they were at `mark`. Its own record is
 * asked too: a file outside the worktree, a push or a message shows nowhere
 * else.
 */
export async function sameWork(
	mark: string,
	markNow: () => Promise<string>,
	conversation: () => Promise<Conversation | null>,
): Promise<boolean> {
	if ((await markNow()) !== mark) return false;
	const said = await conversation();
	return said === null || !worked(said);
}
