// What each shell builtin changes in the shell that runs it. Only the ones named
// here are followed: after any other builtin of bash, zsh or a zsh module
// nothing is known, so a missing entry holds more and never less.

/** An argument as the shell reads it; null when that isn't known. */
export type Argument = string | null;

const words = (text: string) => new Set(text.trim().split(/\s+/));

/**
 * Every builtin of bash and zsh, but those that also exist as a program and
 * need a zmodload to replace it, and zsh's log and r, which change nothing.
 */
export const BUILTINS = words(`
	. : [ alias autoload bg bind bindkey break builtin bye caller cd chdir command
	comparguments compadd compcall compctl compdescribe compfiles compgen
	compgroups complete compopt compquote compset comptags comptry compvalues
	continue coproc declare dirs disable disown echo echotc echoti emulate enable
	eval exec exit export false fc fg float functions getcap getln getopts hash
	help history integer jobs kill let limit local logout mapfile noglob
	nocorrect pcre_compile pcre_match pcre_study popd print printf private pushd
	pushln pwd read readarray readonly rehash return sched set setcap setopt
	shift shopt source strftime suspend syserror sysopen sysread sysseek syswrite
	test times trap true ttyctl type typeset ulimit umask unalias unfunction
	unhash unlimit unset unsetopt vared wait whence where which zcompile zcurses
	zdelattr zf_chgrp zf_chmod zf_chown zf_ln zf_mkdir zf_mv zf_rm zf_rmdir
	zf_sync zformat zftp zgdbmpath zgetattr zle zlistattr zmodload zparseopts
	zprof zpty zregexparse zselect zsetattr zsocket zstat zstyle zsystem ztcp
	ztie zuntie
`);

/** Builtins that change no variable, directory or function. */
const CHANGES_NOTHING = words(
	': [ echo false kill pwd shift test true type umask whence where which',
);

/** Builtins the walk follows itself. */
const FOLLOWED = words(
	'. break cd chdir continue eval exec exit return source trap',
);

/** Builtins whose arguments may be array assignments. */
export const DECLARES = new Set([
	'declare',
	'typeset',
	'local',
	'export',
	'readonly',
]);

/** Words before a command that leave it the shell's own to run. */
export const PRECOMMANDS = new Set([
	'command',
	'builtin',
	'noglob',
	'nocorrect',
	'-',
	'exec',
]);

// Shell options that change neither what a word expands to beyond what is
// followed here nor which variables are set.
const PLAIN_OPTIONS = words(`
	errexit errtrace extglob failglob globstar inheriterrexit noclobber nonomatch
	nounset pipefail shwordsplit verbose xtrace
`);

const isPlainOption = (option: Argument): boolean =>
	option !== null &&
	PLAIN_OPTIONS.has(option.toLowerCase().replaceAll('_', ''));

/** The key a function's definition has among what is known: a name with (). */
export const functionKey = (name: string): string => `${name}()`;

const NAME = /^[A-Za-z_]\w*$/;

/** The names in `args`, or null when one of them can't be read. */
function namesIn(args: readonly Argument[]): string[] | null {
	const names = args.map(
		arg => /^([A-Za-z_]\w*)(?:\[|=|$)/.exec(arg ?? '')?.[1],
	);
	return names.every(name => name !== undefined) ? names : null;
}

/** The names read sets, past its options and their values. */
function namesRead(args: readonly Argument[]): string[] | null {
	const names: Argument[] = [];
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === null) return null;
		if (!arg.startsWith('-') || names.length > 0) {
			// zsh's read "x?prompt"
			names.push(arg.replace(/\?.*$/s, ''));
			continue;
		}

		// -a and -A come before the name, and the rest before a value.
		if (!/^-(?:[rseEq]*[aA]?|[rse]*[dinNptu])$/.test(arg)) return null;
		// The value of one of these is no name, whatever it is.
		if (/[dinNptu]$/.test(arg)) index++;
	}

	return namesIn(names);
}

/** Whether set, shopt or setopt leaves the meaning of what follows it. */
function keepsMeaning(program: string, args: readonly Argument[]): boolean {
	if (program !== 'set')
		return args.every(
			arg => (arg !== null && /^-[squ]+$/.test(arg)) || isPlainOption(arg),
		);
	// Past -- or a first word, they are the positional parameters.
	for (let index = 0; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === '--') return true;
		if (arg === null) return index > 0;
		if (!/^[-+]/.test(arg)) return true;
		if (!/^[-+][euxvo]+$/.test(arg)) return false;
		if (arg.includes('o') && !isPlainOption(args[++index] ?? null))
			return false;
	}

	return true;
}

/**
 * The variables a builtin sets by name, or null when nothing is known after
 * it. A program that isn't a builtin sets none.
 */
export function setByBuiltin(
	program: string,
	args: readonly Argument[],
): string[] | null {
	if (
		!BUILTINS.has(program) ||
		CHANGES_NOTHING.has(program) ||
		FOLLOWED.has(program)
	)
		return [];
	const [first = '', second = null] = args;
	switch (program) {
		case 'printf': {
			if (first === null) return null;
			if (!first.startsWith('-v')) return [];
			return first === '-v' && second !== null && NAME.test(second)
				? [second]
				: null;
		}

		case 'print': {
			return args.some(arg => arg === null || /^-.*[vzsS]/s.test(arg))
				? null
				: [];
		}

		case 'wait': {
			// wait -p NAME; what else it may be given is a process.
			return args.some(arg => arg?.startsWith('-')) ? null : [];
		}

		case 'read': {
			return namesRead(args);
		}

		case 'unset': {
			const names = namesIn(args.filter(arg => !/^-[fv]$/.test(arg ?? '')));
			return names && [...names, ...names.map(name => functionKey(name))];
		}

		case 'set':
		case 'shopt':
		case 'setopt':
		case 'unsetopt': {
			return keepsMeaning(program, args) ? [] : null;
		}

		default: {
			return DECLARES.has(program) && args.every(arg => !arg?.startsWith('-'))
				? namesIn(args)
				: null;
		}
	}
}
