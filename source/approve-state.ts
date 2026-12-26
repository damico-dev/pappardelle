// What a command may do with Pappardelle's own state, the .pappardelle
// directory where the holds and their approvals are kept: only read it. Once a
// command names the state, a program that isn't known to only read is held
// when it is given the state, or anything that may turn out to be the state.

import {
	gitSubcommand,
	invocationStart,
	pastRtk,
	programIn,
	programName,
	shellScriptAt,
} from './approve-rules.ts';
import {bare, unescaped} from './shell-quote.ts';
import type {ExpandedWord, ReadCommand} from './shell-walk.ts';

const STATE = /\.pappardelle(?:\/|$|[\s"';:&|(),}])/i;
/**
 * The part of a name before its first glob, brace or expansion: .pap in
 * ~/.pap* and ~/.pap$'\x70'….
 */
const BEFORE_GLOB =
	/(?:^|[\s/='"{,])(\.[\w.-]*(?=[*?[{])|\.p[\w.-]*(?=[,}])|\.(?:p[\w.-]*)?(?=[$`]))/g;
/** A glob that may match the dot too, with dotglob: ~/*pappardelle. */
const AFTER_GLOB = /[*?\]}]\.?pappardelle(?:\/|$|[\s"';:&|(),}])/i;

/**
 * Whether a pattern with some of the name in it matches it, as find's -name
 * and -regex do: *papp*. Theirs match the dot too.
 */
function matchesName(text: string): boolean {
	return text
		.replaceAll('.*', '*')
		.replaceAll('\\', '')
		.split('/')
		.some(part => {
			if (!/^[\w.*?[\]-]*[*?[][\w.*?[\]-]*$/.test(part)) return false;
			if (!/[a-z]{3}/i.test(part)) return false;
			return new Bun.Glob(part.toLowerCase()).match('.pappardelle');
		});
}

/**
 * Whether `text` names the state, or is a glob that may match it. In a
 * `pattern` a lone dot before the glob is any character: rg ".*foo".
 */
function names(text: string, pattern: boolean): boolean {
	const plain = bare(text);
	return (
		STATE.test(plain) ||
		AFTER_GLOB.test(plain) ||
		matchesName(plain) ||
		[...plain.matchAll(BEFORE_GLOB)].some(
			([, before]) =>
				!(pattern && before === '.') &&
				'.pappardelle'.startsWith(before!.toLowerCase()),
		)
	);
}

/**
 * Whether a word names the state, by any of the values it can have.
 * `pattern`: whether what it is given to reads a quoted one as a pattern.
 */
export const namesState = (
	{source, spelled, values, several}: ExpandedWord,
	pattern = false,
): boolean =>
	[source, unescaped(source), spelled, ...(values ?? [])].some(text =>
		names(text, pattern && !several),
	);

/**
 * Whether a program reads a quoted .* as a pattern or as text, and passes it to
 * nothing that would take it for file names.
 */
export const takesPatterns = (
	program: string,
	args: readonly ExpandedWord[],
): boolean =>
	!/^(?:echo|fd|find|printf)$/.test(programName(program)) &&
	(onlyReads(program, args) || onlyQuotes(program, args));

export const isState = (target: string): boolean => STATE.test(target);

/** Whether a word ends in the start of the state's name: A=~/.pappard. */
function startsState({source, spelled}: ExpandedWord): boolean {
	return [source, spelled].some(text => {
		const last = /(?:^|[/=:])(\.[^/=:]*)$/.exec(bare(text))?.[1] ?? '';
		return last.length > 1 && '.pappardelle'.startsWith(last.toLowerCase());
	});
}

/** Variables that decide which program a name runs, or what one runs itself. */
const LOADS =
	/^(?:PATH|path|ENV|BASH_ENV|AWKPATH|HOME|ZDOTDIR|(?:LD|DYLD|GIT|XDG)_\w+|\w*(?:CONFIG_PATH|OPTIONS|OPTS|PAGER))$/;
/** Builtins that give their arguments to every program after them. */
const EXPORTS = new Set(['declare', 'export', 'readonly', 'typeset']);

/** What a whole command says of the state, whichever part of it runs first. */
export class StateUse {
	named = false;
	/** A variable that holds the state, which any program may be given. */
	variable: string | null = null;
	/** A variable the command sets that can change what a reader runs. */
	loads: string | null = null;

	add({words, invocations, sets}: ReadCommand) {
		// What a program does with a pattern is judged with its arguments below.
		const given = new Set(
			invocations.flatMap(({words}) => words.map(({source}) => source)),
		);
		this.named ||= words.some(
			word => namesState(word, given.has(word.source)) || startsState(word),
		);
		// sqlite3 runs what its own config file says first.
		this.loads ??= words.some(({spelled}) => spelled.includes('sqliterc'))
			? '.sqliterc'
			: ([...sets].find(name => LOADS.test(name)) ?? null);
		for (const {assigns, words} of invocations) {
			const spelled = words.map(word => word.spelled);
			const start = invocationStart(spelled);
			const [program, ...args] = pastRtk(words.slice(start));
			const name = program?.spelled ?? '';
			// bash -c's script is read as a command of its own.
			const script = shellScriptAt([name, ...args.map(word => word.spelled)]);
			const patterns = takesPatterns(name, args);
			this.named ||= args.some(
				(word, index) => index + 1 !== script && namesState(word, patterns),
			);
			// env A=1 x and export A=1 set A for what runs.
			const set = [
				...words.slice(0, start),
				...(EXPORTS.has(name) ? args : []),
			].flatMap(value => {
				const variable = /^([A-Za-z_]\w*)=/.exec(value.spelled)?.[1];
				return variable ? [{name: variable, value}] : [];
			});
			for (const {name, value} of [...assigns, ...set]) {
				if (namesState(value)) this.variable ??= name;
				if (LOADS.test(name)) this.loads ??= name;
			}
		}
	}
}

const ALWAYS_READ = `
	: [ basename break cat cmp column comm continue cut date
	declare df diff dirname du echo egrep exit export false fgrep
	grep head jq local ls md5sum nl od paste pgrep printf ps pwd
	read readlink readonly realpath return seq set sha1sum
	sha256sum shift sleep stat strings tac tail test tr true type
	uname unset wait wc whereis which
`
	.trim()
	.split(/\s+/);
/** The programs that only read, but for the arguments that make them write. */
const ONLY_READ: ReadonlyMap<string, RegExp | null> = new Map([
	...ALWAYS_READ.map(name => [name, null] as const),
	['fd', /^(?:-\w*[xX]|--exec)/],
	['file', /^(?:-\w*C|--c)/],
	// The gate reads what -exec runs as a command of its own.
	['find', /^-(?:delete|f(?:print|ls))/],
	['rg', /^--(?:pre|hostname-bin)(?:=|$)/],
	['sort', /^(?:-\w*[oT]|--[oct])/],
	['tree', /^(?:-\w*[oR]|--o)/],
	['uniq', /^$/],
	['xxd', /^-\w*r/],
]);
/** Take the file they write as their second operand. */
const WRITES_SECOND = new Set(['uniq', 'xxd']);

/** A [ ] in a sed pattern without its delimiter, where seds don't agree. */
function bracket(delimiter: string): string {
	const start = String.raw`\[(?:\^\]|\^(?!\])|\]|(?![\^\]]))`;
	// [[:alpha:] is only closed in some seds.
	return String.raw`${start}(?:\[:[a-z]+:\]|(?!\[[:.=]|${delimiter})[^\]\n])*\]`;
}

/** An address in a sed script: 5, $ or /x/. */
const ADDRESS = String.raw`(?:\d+|\$|/(?:[^/\\\n[]|\\.|${bracket('/')})*/I?)`;
/** A sed command that only prints: p, d, q, = or s/x/y/. */
const PRINTS = String.raw`\s*(?:${ADDRESS}(?:,\+?${ADDRESS})?\s*!?)?\s*(?:[pdq=]|s([|/,#@:])(?:(?!\1)[^\\\n[]|\\.|${bracket(String.raw`\1`)})*\1(?:(?!\1)[^\\\n]|\\.)*\1[gpI\d]*)\s*(?:[;\n]|$)`;

function onlyPrints(script: string): boolean {
	const command = new RegExp(PRINTS, 'y');
	while (command.lastIndex < script.length)
		if (!command.test(script)) return false;
	return true;
}

const SQL_READS = /^\s*(?:(?:select|with)\b|$)/i;
const SQL_WRITES =
	/\b(?:alter|attach|create|delete|detach|drop|edit|insert|into|load_extension|reindex|replace|update|vacuum|writefile)\b/i;
const SQLITE_READS = /^\s*\.(?:dump|indexes|schema|tables)(?:\s+[\w%]+)?\s*$/;
const SQLITE_PLAIN =
	/^--?(?:ascii|batch|bail|box|column|csv|header|html|json|line|list|markdown|noheader|quote|readonly|safe|table|tabs)$/;

const onlyQueries = (statement: string): boolean =>
	SQLITE_READS.test(statement) ||
	(!SQL_WRITES.test(statement) &&
		statement.split(';').every(each => SQL_READS.test(each)));

/** awk's >, | and system() write or run; >= only compares. */
const AWK_WRITES = /[>|@]|\b(?:getline|system)\b/;

/**
 * Whether a word may turn out to be an option, or hold one: $X, *, {a,-o} or
 * ~/x$X where X=' -o y'.
 */
const mayBeOption = ({source, spelled, values, several}: ExpandedWord) =>
	(!values && /^[-$`]/.test(spelled)) ||
	(several &&
		(/[{$`]/.test(source.replaceAll('{}', '')) || /^[*?[]/.test(spelled)));

/** Whether it is some other program of a known name: ./cat or /tmp/x/cat. */
const isElsewhere = (program: string): boolean =>
	program.includes('/') && !/^\/(?:usr\/)?bin\/[^/]+$/.test(program);

/**
 * Whether a program is known to only read, whatever its arguments turn out to
 * be.
 */
export function onlyReads(
	program: string,
	args: readonly ExpandedWord[],
): boolean {
	if (isElsewhere(program)) return false;
	const name = programName(program);
	const writes = ONLY_READ.get(name);
	if (writes === null) return true;
	if (args.some(word => mayBeOption(word))) return false;
	const valuesOf = ({values, spelled}: ExpandedWord) => values ?? [spelled];
	// Every word after -- is an operand.
	const last = args.findIndex(({spelled}) => spelled === '--');
	const isOption = (word: ExpandedWord) =>
		(last === -1 || args.indexOf(word) < last) &&
		valuesOf(word).some(value => /^-./.test(value));
	const options = args
		.filter(word => isOption(word))
		.flatMap(word => valuesOf(word));
	const operands = args.filter(
		(word, index) => index !== last && !isOption(word),
	);
	if (writes)
		return (
			!options.some(option => writes.test(option)) &&
			!(
				WRITES_SECOND.has(name) &&
				(operands.length > 1 || operands.some(word => word.several))
			)
		);
	/** Whether a script is known, and `test` passes for all it can be. */
	const each = (
		script: ExpandedWord | undefined,
		test: (text: string) => boolean,
	) => script?.values?.every(value => test(value)) ?? false;
	switch (name) {
		case 'awk':
		case 'gawk':
		case 'mawk': {
			let at = 0;
			while (/^-[Fv]/.test(args[at]?.spelled ?? ''))
				at += args[at]!.spelled.length === 2 ? 2 : 1;
			const script = args[at];
			return (
				!(script && isOption(script)) &&
				each(script, text => !AWK_WRITES.test(text.replaceAll('>=', '')))
			);
		}

		case 'sed': {
			return (
				options.every(option => /^-[nErsuz]+$/.test(option)) &&
				each(operands[0], text => onlyPrints(text))
			);
		}

		case 'sqlite3': {
			const [, ...statements] = operands;
			return (
				statements.length > 0 &&
				!operands.some(word => word.several) &&
				options.every(option => SQLITE_PLAIN.test(option)) &&
				statements.every(statement => each(statement, onlyQueries))
			);
		}

		default: {
			return false;
		}
	}
}

/** Git's subcommands that only read the repository. */
const GIT_READS =
	/^(?:blame|cat-file|describe|diff|log|ls-files|ls-tree|merge-base|rev-list|rev-parse|show|status)$/;

/**
 * Whether a program that isn't given the state leaves it alone: one that only
 * reads, or one that runs nothing the gate can't see. Anything else may be a
 * script, or run one.
 */
export function leavesStateAlone(
	program: string,
	args: readonly ExpandedWord[],
): boolean {
	if (onlyReads(program, args)) return true;
	if (program === 'git') {
		const [sub = '', ...rest] = args.map(word => word.spelled);
		return GIT_READS.test(sub) && !rest.some(word => GIT_RUNS.test(word));
	}

	return /^(?:cd|kill|mktemp|popd|pushd|trap|ln)$/.test(program);
}

/** Git's subcommands that take a message or a pattern, and what git runs. */
const GIT_QUOTES = /^(?:commit|diff|grep|log|notes|show|tag)$/;
const GIT_RUNS = /^(?:-O|--(?:ext|op|ou))/;

/** Whether a program only searches for its arguments or sends them as text. */
export function onlyQuotes(
	program: string,
	args: readonly ExpandedWord[],
): boolean {
	if (isElsewhere(program)) return false;
	const spelled = args.map(word => word.spelled);
	switch (programName(program)) {
		case 'egrep':
		case 'fgrep':
		case 'grep':
		case 'rg': {
			return onlyReads(program, args);
		}

		case 'git': {
			const [sub = '', ...rest] = gitSubcommand(['git', ...spelled]);
			const before = spelled.slice(0, spelled.length - rest.length - 1);
			return (
				GIT_QUOTES.test(sub) &&
				!before.includes('-c') &&
				// An editor may be a shell.
				!rest.some(
					word => GIT_RUNS.test(word) || /^(?:-[a-z]*e|--edit)/.test(word),
				)
			);
		}

		case 'gh':
		case 'glab': {
			return /^(?:api|issue|mr|pr|release|run|search)$/.test(spelled[0] ?? '');
		}

		case 'acli':
		case 'bd': {
			return !spelled.includes('config');
		}

		default: {
			return false;
		}
	}
}

/** Text of more than one word that names the state, which a command prints. */
export function writtenAboutState(
	words: readonly ExpandedWord[],
): ExpandedWord | undefined {
	const [first, ...args] = programIn(words);
	if (!first || !/^(?:echo|print|printf)$/.test(programName(first.spelled)))
		return undefined;
	const text = args.filter(({spelled}) => !/^-\w+$/.test(spelled));
	return /\S\s+\S/.test(text.map(({spelled}) => spelled).join(' '))
		? text.find(word => namesState(word))
		: undefined;
}
