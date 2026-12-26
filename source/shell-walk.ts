// Follows a parsed shell command the way the shell runs it, to say which
// commands it can run and what each word, variable and directory can be by
// then. A value is every string it may be, or null where that isn't known.
//
// Only what is written out here is followed. After anything else, such as a
// builtin that isn't in shell-builtins.ts, a break that may leave more than its
// loop or a program that can't be read, no variable and no directory is known.
// A variable stands for every value the command gives it anywhere, so that no
// mistake about the order things run in can hide one.
//
// A rule that holds only a value it can read would miss one the walk no longer
// knows. So the command is also followed as if what isn't followed changed
// nothing: these are its guesses, which can hold it and never approve it.

import path from 'node:path';
import {
	BUILTINS,
	functionKey,
	PRECOMMANDS,
	setByBuiltin,
	type Argument,
} from './shell-builtins.ts';
import {
	parseShell,
	scriptsOf,
	UnreadableShell,
	type Assignment,
	type Redirect,
	type Script,
	type ShellFunction,
	type ShellNode,
	type SimpleCommand,
	type Word,
	type WordPart,
} from './shell-parser.ts';
import {unquoted} from './shell-quote.ts';

/** Every string something can be; null when it can be anything. */
export type Values = readonly string[] | null;

/** A word as the shell expands it when the command runs. */
export type ExpandedWord = {
	source: string;
	/**
	 * One string for rules that read a word by name: its value when there is
	 * just one, else as written without quotes, so an expansion that isn't
	 * known still shows its $ or backtick.
	 */
	spelled: string;
	/** Every string it can be; null when it can be anything. */
	values: Values;
	/** Whether some of it comes from a command: $(…), backticks or <(…). */
	fromCommand: boolean;
	/** Whether the shell may make several words of it, or none. */
	several: boolean;
};

export type Invocation = {
	words: readonly ExpandedWord[];
	redirects: ReadonlyArray<{op: string; target: ExpandedWord}>;
	/** Where the shell can be when it runs. */
	cwd: Values;
	/** Whether a pipe, a heredoc or another command is its input. */
	fed: boolean;
	/** Whether a file is its input: x < file. */
	reads: boolean;
	/** The variables set in front of it, or all it does when it has no words. */
	assigns: ReadonlyArray<{name: string; value: ExpandedWord}>;
	/** Words left out of it, since each may be empty and unquoted. */
	dropped: readonly ExpandedWord[];
};

type WalkOptions = {
	cwd: Values;
	/** Where mktemp makes its files; null when that isn't known. */
	tempDir: string | null;
	/** Whether its own input is a pipe, a heredoc or another command. */
	fed?: boolean;
};

const MAX_VALUES = 64;
const MAX_LOOP_PASSES = 4;
const MAX_CALL_DEPTH = 8;
const MAX_STEPS = 20_000;
/** Readings after which a variable that keeps growing stops being known. */
const MAX_READINGS = 4;
/** How many words that may be empty are each read as there and as not. */
const MAX_EMPTY = 4;

type State = {
	/**
	 * The variables set on every way here, with what they were set to, and the
	 * functions defined, by functionKey.
	 */
	variables: ReadonlyMap<string, readonly string[]>;
	/** Whether something that isn't followed ran: nothing is known from here. */
	lost: boolean;
	cwd: Values;
};

/** The state after a command that succeeded, and after one that failed. */
type Outcome = {ok: State | null; failed: State | null};

const either = (state: State | null): Outcome => ({ok: state, failed: state});

const joinOutcomes = (...outcomes: readonly Outcome[]): Outcome => ({
	ok: join(...outcomes.map(({ok}) => ok)),
	failed: join(...outcomes.map(({failed}) => failed)),
});

function union(left: Values, right: Values): Values {
	if (!left || !right) return null;
	const all = [...new Set([...left, ...right])];
	return all.length > MAX_VALUES ? null : all;
}

function join(...states: Array<State | null>): State | null {
	let joined: State | null = null;
	for (const state of states)
		joined = joined && state ? joinTwo(joined, state) : (joined ?? state);
	return joined;
}

function joinTwo(left: State, right: State): State {
	if (left === right) return left;
	const variables = new Map<string, readonly string[]>();
	for (const [name, values] of left.variables) {
		const both = union(values, right.variables.get(name) ?? null);
		if (both) variables.set(name, both);
	}

	return {
		variables,
		lost: left.lost || right.lost,
		cwd: union(left.cwd, right.cwd),
	};
}

function same(left: State, right: State): boolean {
	const equal = (one: Values, other: Values) =>
		one === other ||
		(one !== null &&
			other !== null &&
			one.length === other.length &&
			one.every(value => other.includes(value)));
	return (
		left.lost === right.lost &&
		equal(left.cwd, right.cwd) &&
		left.variables.size === right.variables.size &&
		[...left.variables].every(([name, values]) =>
			equal(values, right.variables.get(name) ?? null),
		)
	);
}

/** Without some names, which may have been set to anything by now. */
function without(state: State, names: Iterable<string>): State {
	const variables = new Map(state.variables);
	for (const name of names) variables.delete(name);
	return {...state, variables};
}

const loseAll = (state: State): State => ({
	...state,
	variables: new Map(),
	lost: true,
	cwd: null,
});

/**
 * Every word that flat lists such as {a,b,} make of a bare word, or null for a
 * range, a nested list or more than `most` words.
 */
function expandBraces(text: string, most: number): string[] | null {
	const open = text.indexOf('{');
	const close = text.indexOf('}');
	if (open === -1) return close === -1 ? [text] : null;
	if (close < open) return null;
	const options = text.slice(open + 1, close).split(',');
	if (options.length < 2 || options.some(option => option.includes('{')))
		return null;
	const rest = expandBraces(text.slice(close + 1), most);
	if (!rest || rest.length * options.length > most) return null;
	return options.flatMap(option =>
		rest.map(tail => text.slice(0, open) + option + tail),
	);
}

// Characters a bare word may hold and still be read here. Anything else
// ([ ] classes, ~, zsh glob operators) isn't followed.
const PLAIN_BARE = /^[\w./@%+=:,*?{}-]*$/;
// What an unquoted variable may hold for bash and zsh to read it the same way.
const PLAIN_VALUE = /^[\w./@%+=:,-]*$/;

/** The index of the program, past any precommand and its options. */
function programAt(words: ReadonlyArray<string | null>): number {
	let at = 0;
	while (
		PRECOMMANDS.has(words[at] ?? '') ||
		(at > 0 && /^-[-pal]+$/.test(words[at] ?? ''))
	)
		at++;
	return at;
}

const MOVES = new Set(['cd', 'chdir']);
/** Builtins that run text, which one that isn't theirs would hide. */
const RUNS_TEXT = new Set([...PRECOMMANDS, 'eval', 'source', '.', 'trap']);
/** Signals of a trap that may run between any two commands, or in a subshell. */
const RUNS_ANYWHERE = /^(?:SIG)?(?:DEBUG|ERR|RETURN|ZERR)$/;
/** A program's name that zsh would take for an assignment: Dé=x. */
const LIKE_ASSIGNMENT = /^[\p{L}_][^\s=/]*=/u;
/** Precommands that leave a function's name to the function. */
const KEEPS_FUNCTIONS = new Set(['noglob', 'nocorrect', '-']);
/** Variables the shell sets itself, whatever the command gave them. */
const SHELL_VARIABLES = new Set(
	`
	_ OLDPWD PWD REPLY reply MATCH match mbegin mend MAPFILE OPTARG OPTIND
	status pipestatus PIPESTATUS argv RANDOM SRANDOM SECONDS LINENO COPROC
	HISTCMD FUNCNAME DIRSTACK GROUPS SHELLOPTS BASHOPTS BASHPID PPID UID EUID
	GID EGID USERNAME HOST HOSTNAME HOSTTYPE MACHTYPE OSTYPE VENDOR CPUTYPE
	SHLVL TTY TTYIDLE ERRNO COLUMNS LINES signals errnos keymaps widgets
	history historywords jobdirs jobstates jobtexts parameters usergroups
	modules builtins funcstack functrace funcfiletrace funcsourcetrace
	patchars reswords sysparams langinfo terminfo termcap
	PS1 PS2 PS3 PS4 PROMPT PROMPT2 PROMPT3 PROMPT4 prompt RPS1 RPS2 RPROMPT
	RPROMPT2 SPROMPT PATH path CDPATH cdpath MANPATH manpath FIGNORE fignore
	MAILPATH mailpath PSVAR psvar WATCH watch HISTCHARS histchars
	`
		.trim()
		.split(/\s+/),
);
const setByShell = (name: string): boolean =>
	SHELL_VARIABLES.has(name) ||
	/^(?:EPOCH|BASH_|COMP_|READLINE_|ZSH_)/.test(name);
/** Tables of what a name runs, and lists of functions the shell calls. */
const RUNS_LATER =
	/^(?:functions|commands|options|dirstack|nameddirs|userdirs|(?:READ)?NULLCMD|[gs]?aliases|dis_\w+|BASH_(?:ALIASES|CMDS)|fpath|FPATH|module_path|(?:chpwd|periodic|precmd|preexec|zshaddhistory|zshexit)_functions)$/;
/** Functions the shell calls on its own. */
const HOOK =
	/^(?:TRAP[A-Z]\w*|chpwd|periodic|precmd|preexec|zshaddhistory|zshexit|command_not_found_handler?)$/;
/** zsh modules that add neither a way to write files nor a program's name. */
const PLAIN_MODULE = /^zsh\/(?:datetime|mathfunc|zselect)$/;
const isText = (word: Word) => word.parts.every(part => part.kind === 'text');

const textOf = (word: Word): string | null =>
	isText(word)
		? word.parts.map(part => (part.kind === 'text' ? part.text : '')).join('')
		: null;

/** Whether a redirect gives a command input that isn't a file. */
const feeds = ({op, descriptor, target}: Redirect): boolean =>
	// 0>&3 is 0<&3.
	(op.startsWith('>') && /^0+$/.test(descriptor)) ||
	(op.includes('<') &&
		(!op.endsWith('<') ||
			op.includes('<<') ||
			target.parts.some(part => part.kind === 'process')));

/** Whether it isn't an option with an x: jobs -lx rm runs rm. */
const isPlainOption = (value: string): boolean => !/^-\w*x/.test(value);

/** Whether a command is an exec, past what may come before it. */
function isExec(words: readonly Word[]): boolean {
	const texts = words.map(word => textOf(word));
	const at = texts.indexOf('exec');
	return (
		at !== -1 &&
		texts
			.slice(0, at)
			.every(
				text => text === null || PRECOMMANDS.has(text) || text.startsWith('-'),
			)
	);
}

/** The commands and loops directly inside a node, and the words it expands. */
function insideOf(node: ShellNode): {nodes: ShellNode[]; words: Word[]} {
	const of = (...scripts: Script[]) =>
		scripts.flatMap(script => script.map(statement => statement.node));
	const targets = (redirects: readonly Redirect[]) =>
		redirects.map(({target}) => target);
	switch (node.kind) {
		case 'simple': {
			return {
				nodes: [],
				words: [
					...node.assignments.map(({value}) => value),
					...node.words,
					...targets(node.redirects),
				],
			};
		}

		case 'pipeline': {
			return {nodes: node.nodes, words: []};
		}

		case 'and':
		case 'or': {
			return {nodes: [node.left, node.right], words: []};
		}

		case 'not': {
			return {nodes: [node.node], words: []};
		}

		case 'subshell':
		case 'group': {
			return {nodes: of(node.script), words: []};
		}

		case 'redirected': {
			return {nodes: [node.node], words: targets(node.redirects)};
		}

		case 'if': {
			return {
				nodes: of(node.condition, node.body, node.otherwise),
				words: [],
			};
		}

		case 'loop': {
			return {nodes: of(node.condition, node.body), words: []};
		}

		case 'for': {
			return {nodes: of(node.body), words: node.words ?? []};
		}

		case 'case': {
			return {
				nodes: of(...node.branches.map(({body}) => body)),
				words: [
					node.subject,
					...node.branches.flatMap(({patterns}) => patterns),
				],
			};
		}

		case 'test': {
			return {nodes: [], words: node.words};
		}

		case 'function': {
			return {nodes: [node.body], words: []};
		}
	}
}

/** The variables expanding `words` sets, as ${D:=x} and $((D = 1)) do. */
const setByExpanding = (words: readonly Word[]): string[] =>
	words.flatMap(({parts}) =>
		parts.flatMap(part => (part.kind === 'opaque' ? part.sets : [])),
	);

/** What a function can change in the shell that calls it. */
type Changes = {
	names: Set<string>;
	/** Whether something unread can set any variable. */
	all: boolean;
	moves: boolean;
};

function changesIn(node: ShellNode, before?: Changes): Changes {
	const changes = before ?? {names: new Set(), all: false, moves: false};
	const {nodes, words} = insideOf(node);
	const set = [...setByExpanding(words)];
	if (node.kind === 'for') set.push(node.name);
	if (node.kind === 'simple') {
		set.push(...node.assignments.map(({name}) => name));
		// printf {-v,D} x sets D.
		const texts = node.words.map(word =>
			isPattern(word) && textOf(word) !== '[' ? null : textOf(word),
		);
		const at = programAt(texts);
		const program = texts[at] ?? '';
		const byBuiltin = setByBuiltin(program, texts.slice(at + 1));
		set.push(...(byBuiltin ?? []).filter(name => !name.endsWith('()')));
		const unread = ['eval', 'source', '.'].includes(program);
		changes.all ||= unread || byBuiltin === null;
		changes.moves ||= unread || MOVES.has(program);
	}

	for (const name of set) changes.names.add(name);
	for (const inner of nodes) changesIn(inner, changes);
	return changes;
}

/** The programs a node runs in the shell itself; null for one not known. */
function programsIn(node: ShellNode): Array<string | null> {
	const {nodes} = insideOf(node);
	const texts =
		node.kind === 'simple' ? node.words.map(word => textOf(word)) : [];
	const at = programAt(texts);
	return [
		...texts.slice(at, at + 1),
		...nodes.flatMap(inner => programsIn(inner)),
	];
}

/** Whether an unquoted $IFS makes several words of one: rm${IFS}x. */
const splitsOnIfs = ({source, parts}: Word): boolean =>
	parts.some(
		part =>
			(part.kind === 'parameter' && part.name === 'IFS' && !part.quoted) ||
			(part.kind === 'opaque' && /\$\{IFS\W/.test(source)),
	);

/**
 * Whether exit, return or break leaves for certain. With words that aren't one
 * number the shell may report an error and go on.
 */
const leaves = (args: readonly ExpandedWord[]): boolean =>
	args.length === 0 ||
	(args.length === 1 &&
		(/^"?\$\?"?$/.test(args[0]!.source) ||
			(args[0]!.values?.every(value => /^\d+$/.test(value)) ?? false)));

/**
 * Whether a redirect may fail, and its command then not run. Those that only
 * send output on to where it already goes can't.
 */
const mayFail = ({op, target}: Redirect): boolean =>
	!op.startsWith('<<') && !/^(?:[12-]|\/dev\/null)$/.test(target.source);

/** A word of a command, and what it can be there. */
type GivenWord = {written: Word; word: ExpandedWord};
/** One way the shell may read a command's words. */
type GivenWords = {given: GivenWord[]; dropped: ExpandedWord[]};

/** "$@" and "${a[@]}", which are no word when there is nothing in them. */
const NO_WORDS = /^(?:"(?:\$@|\$\{[^"}]*@[^"}]*\})")+$/;
/** Whether the shell may make other words of what is written. */
const isPattern = ({parts}: Word): boolean =>
	parts.some(
		part => part.kind === 'text' && !part.quoted && /[*?[{]/.test(part.text),
	);

/** Whether an unquoted word may be empty, and the shell then drops it. */
function mayBeEmpty({parts}: Word, {values}: ExpandedWord): boolean {
	if (parts.some(part => 'quoted' in part && part.quoted)) return false;
	return (
		values?.includes('') ??
		parts.every(part =>
			part.kind === 'text'
				? /^(?:[{},]*,[{},]*)?$/.test(part.text)
				: part.kind !== 'process',
		)
	);
}

/** `word` where it isn't empty. */
function whenNotEmpty(word: ExpandedWord): ExpandedWord {
	const values = word.values?.filter(Boolean) ?? [];
	return values.length === 0
		? word
		: {
				...word,
				values,
				spelled: values.length === 1 ? values[0]! : word.spelled,
			};
}

/** Whether a program's name may turn out to be a builtin or a function. */
function mayBeBuiltin({values, several, spelled}: ExpandedWord): boolean {
	// "$D/bin/x" is a file whatever $D is.
	return values === null
		? several || !spelled.includes('/')
		: values.length > 1 && values.some(value => !value.includes('/'));
}

/** How the last $(…) of an assignment ended, where that decides the path. */
type Ended = 'ok' | 'failed' | 'either';

/** Every value the command gives each variable, wherever it does. */
class GivenValues {
	/** Whether a value was added since this was last false. */
	grew = false;
	/** Whether a variable that gets another value stops being known. */
	settles = false;
	private readonly values = new Map<string, Values>();

	/** `guesses`: whether to keep what is known when another value isn't. */
	constructor(private readonly guesses: boolean) {}

	add(name: string, values: Values) {
		if (this.guesses && (!values || this.settles)) return;
		const known = this.values.has(name) ? this.values.get(name)! : [];
		const all = union(known, values) ?? (this.guesses ? known : null);
		if (known === null || all?.length === known.length) {
			if (!this.values.has(name)) this.values.set(name, known);
			return;
		}

		this.values.set(name, this.settles ? null : all);
		this.grew = true;
	}

	of(name: string): Values {
		return this.values.get(name) ?? null;
	}
}

class Walker {
	readonly invocations: Invocation[] = [];
	/** Every word the shell expands, whatever it is for. */
	readonly words: ExpandedWord[] = [];
	/** Every variable it may set by name. */
	readonly sets = new Set<string>();
	private readonly searched = new Set<Script>();
	readonly functions = new Map<string, ShellFunction[]>();
	readonly heredocs: Heredoc[] = [];
	/** The words a test or a case only compares. */
	readonly compared = new Set<ExpandedWord>();
	private readonly called = new Set<string>();
	private readonly texts = new Map<string, Script>();
	/** What may run between any two commands: a trap's script, or a hook. */
	private readonly interrupts: ShellNode[] = [];
	/** The traps set in this shell, each in every state it can run in. */
	private traps = new Map<string, State>();
	/** Whether a pipe or a heredoc is the input of what runs. */
	private fed = false;
	private reads = false;
	/** Whether an exec gives the shell itself another input: exec < <(x). */
	private refed = false;
	/** Whether a glob that matches nothing may be no word. */
	private readonly dropsGlobs: boolean;
	/** An IFS other than the shell's own splits a value anywhere. */
	private readonly splitsAnywhere: boolean;
	private readonly mentionsCdpath: boolean;
	private readonly mentionsTmpdir: boolean;
	/** The states a break or continue leaves the loop with. */
	private breaks: State[] | null = null;
	/** The states a return leaves the function with. */
	private returns: State[] | null = null;
	/** The breaks and returns of every loop and function it is in. */
	private readonly ways: State[][] = [];
	/** Whether it is in a pipe, whose last command zsh runs in the shell itself. */
	private piped = false;
	/** Whether another shell, or something not followed, may call a function. */
	private exposed = false;
	private calls = 0;
	private steps = 0;

	constructor(
		command: string,
		private readonly options: WalkOptions,
		private readonly given: GivenValues,
		/** Whether to follow it as if what isn't followed changed nothing. */
		private readonly guesses: boolean,
	) {
		this.fed = options.fed ?? false;
		const text = unquoted(command);
		this.splitsAnywhere = /\bIFS\b/.test(text);
		this.dropsGlobs = /null_?glob/i.test(text);
		this.mentionsCdpath = /\bcdpath\b/i.test(text);
		this.mentionsTmpdir = /\bTMPDIR\b/.test(text);
	}

	walk(script: Script) {
		for (const {node} of script) this.collect(node);

		const known: State = {
			variables: new Map(),
			lost: false,
			cwd: this.options.cwd,
		};
		// unset -f brings back the builtin a function replaces.
		const start = [...this.functions.keys()].some(name => BUILTINS.has(name))
			? this.lost(known)
			: known;
		const {ok, failed} = this.isolated(() => this.script(script, start));
		// One that is never called may still run some other way, such as from a
		// hook, so its body is read with only what it sets itself known.
		const end = join(ok, failed) ?? this.lost(start);
		const later: State = {
			...end,
			variables: new Map(),
			cwd: this.guesses ? end.cwd : null,
		};
		for (const [name, definitions] of this.functions)
			if (this.exposed || HOOK.test(name) || !this.called.has(name))
				for (const {body} of definitions)
					this.isolated(() => this.inCall(() => this.node(body, later)));
		for (const [name, definitions] of this.functions)
			if (HOOK.test(name))
				this.interrupts.push(...definitions.map(({body}) => body));
		if (this.interrupts.some(node => this.changesShell(node)))
			throw new UnreadableShell(
				'a trap or a hook that changes a variable or the directory',
			);
	}

	/** Whether a node, or a function it calls, sets a variable or moves. */
	private changesShell(node: ShellNode, seen = new Set<string>()): boolean {
		const {names, all, moves} = changesIn(node);
		return (
			names.size > 0 ||
			all ||
			moves ||
			programsIn(node).some(name => {
				if (name === null) return true;
				if (seen.has(name)) return false;
				seen.add(name);
				return (this.functions.get(name) ?? []).some(({body}) =>
					this.changesShell(body, seen),
				);
			})
		);
	}

	/** The functions and heredocs in a script, however deep. */
	private collect(node: ShellNode, nested = false) {
		if (node.kind === 'function') {
			if (RUNS_TEXT.has(node.name) || (nested && BUILTINS.has(node.name)))
				throw new UnreadableShell(`a function named ${node.name}`);
			this.functions.set(node.name, [
				...(this.functions.get(node.name) ?? []),
				node,
			]);
		}

		const {nodes, words} = insideOf(node);
		const redirects =
			node.kind === 'simple' || node.kind === 'redirected'
				? node.redirects
				: [];
		for (const {text} of redirects)
			if (text) this.heredocs.push({text, nested});
		this.refed ||=
			node.kind === 'simple' &&
			isExec(node.words) &&
			redirects.some(
				({op, descriptor}) =>
					/^0+$/.test(descriptor) || (op.startsWith('<') && descriptor === ''),
			);
		const bodies = redirects.flatMap(({body}) => body);
		const scripts = [...words.flatMap(({parts}) => parts), ...bodies].flatMap(
			part => scriptsOf(part),
		);
		for (const inner of [
			...nodes,
			...scripts.flatMap(script => script.map(({node}) => node)),
		])
			this.collect(inner, nested);
	}

	/** Reads the text of an eval or a trap, with the functions it defines. */
	private parsed(text: string): Script {
		const known = this.texts.get(text);
		if (known) return known;
		// Put together from variables, so the command itself doesn't say it.
		const plain = unquoted(text);
		if (
			(/\bIFS\b/.test(plain) && !this.splitsAnywhere) ||
			(/\bcdpath\b/i.test(plain) && !this.mentionsCdpath) ||
			(/\bTMPDIR\b/.test(plain) && !this.mentionsTmpdir)
		)
			throw new UnreadableShell('an eval that changes how words are read');
		const script = parseShell(text);
		this.texts.set(text, script);
		for (const {node} of script) this.collect(node, true);
		return script;
	}

	private script(script: Script, state: State | null): Outcome {
		if (!this.searched.has(script)) {
			this.searched.add(script);
			for (const {node} of script)
				for (const name of changesIn(node).names) {
					if (RUNS_LATER.test(name))
						throw new UnreadableShell(
							`setting ${name} changes what a later word runs`,
						);
					this.sets.add(name);
				}
		}

		let outcome: Outcome = {ok: state, failed: null};
		for (const {node, background} of script) {
			const before = join(outcome.ok, outcome.failed);
			const after = this.node(node, before);
			// In the background it changes nothing here, but zsh and bash differ
			// on enough of these that its changes count as ones that may happen.
			outcome = background
				? {ok: join(before, after.ok, after.failed), failed: null}
				: after;
		}

		return outcome;
	}

	private node(node: ShellNode, reached: State | null): Outcome {
		if (++this.steps > MAX_STEPS)
			throw new UnreadableShell('too many ways it can run');
		// Code after an exit doesn't run; what it says is still checked.
		const state = reached ?? this.lost({...EMPTY, cwd: this.options.cwd});
		const outcome = this.reachable(node, state);
		if (!reached) return either(null);
		for (const [script, set] of this.traps)
			this.traps.set(script, join(set, outcome.ok, outcome.failed)!);
		return outcome;
	}

	private reachable(node: ShellNode, state: State): Outcome {
		switch (node.kind) {
			case 'simple': {
				return this.simple(node, state);
			}

			case 'pipeline': {
				let after: State | null = state;
				for (const [index, each] of node.nodes.entries()) {
					const outcome = this.isolated(() => {
						this.piped = true;
						this.fed ||= index > 0;
						return this.node(each, state);
					});
					// zsh runs the last command in the shell itself.
					after = join(after, outcome.ok, outcome.failed);
				}

				return either(after);
			}

			case 'and': {
				const left = this.node(node.left, state);
				const right = this.node(node.right, left.ok);
				return {ok: right.ok, failed: join(left.failed, right.failed)};
			}

			case 'or': {
				const left = this.node(node.left, state);
				const right = this.node(node.right, left.failed);
				return {ok: join(left.ok, right.ok), failed: right.failed};
			}

			case 'not': {
				const {ok, failed} = this.node(node.node, state);
				return {ok: failed, failed: ok};
			}

			case 'group': {
				return this.script(node.script, state);
			}

			case 'subshell': {
				this.isolated(() => this.script(node.script, state));
				return either(state);
			}

			case 'redirected': {
				const before = this.redirects(node.redirects, state);
				const {fed, reads} = this;
				this.fed ||= node.redirects.some(redirect => feeds(redirect));
				this.reads ||= node.redirects.some(({op}) => op === '<');
				const outcome = this.node(node.node, before);
				this.fed = fed;
				this.reads = reads;
				return node.redirects.some(redirect => mayFail(redirect))
					? {ok: outcome.ok, failed: join(outcome.failed, before)}
					: outcome;
			}

			case 'if': {
				const condition = this.script(node.condition, state);
				const then = this.script(node.body, condition.ok);
				const otherwise = this.script(node.otherwise, condition.failed);
				return {
					ok: join(then.ok, otherwise.ok),
					failed: join(then.failed, otherwise.failed),
				};
			}

			case 'loop': {
				return this.repeated(state, head => {
					const condition = this.script(node.condition, head);
					const [runs, ends] = node.until
						? [condition.failed, condition.ok]
						: [condition.ok, condition.failed];
					const body = this.script(node.body, runs);
					return {next: join(body.ok, body.failed), done: ends};
				});
			}

			case 'for': {
				const words = node.words?.map(word => this.expand(word, state));
				if (node.words) this.expansions(node.words, state);
				const values =
					words?.reduce<Values>(
						(all, word) => union(all, literalValues(word)),
						[],
					) ?? null;
				const before = this.forget(state, setByExpanding(node.words ?? []));
				return this.repeated(before, head => {
					const body = this.script(
						node.body,
						this.assign(head, node.name, values),
					);
					return {next: join(body.ok, body.failed), done: head};
				});
			}

			case 'case': {
				this.compares([node.subject], state);
				const before = this.forget(
					state,
					setByExpanding([
						node.subject,
						...node.branches.flatMap(({patterns}) => patterns),
					]),
				);
				let after = before;
				let falls: State | null = null;
				for (const {patterns, body, continues} of node.branches) {
					this.compares(patterns, before);
					const outcome = this.script(body, join(before, falls));
					const ended = join(outcome.ok, outcome.failed);
					falls = continues ? join(ended, before) : null;
					after = join(after, ended) ?? after;
				}

				return either(after);
			}

			case 'test': {
				this.compares(node.words, state);
				return either(this.forget(state, setByExpanding(node.words)));
			}

			case 'function': {
				// It can be called at any point from here.
				const changes = changesIn(node.body);
				const after = changes.all
					? this.lost(state)
					: this.define(without(state, changes.names), node.name);
				return {
					ok: changes.moves && !this.guesses ? {...after, cwd: null} : after,
					failed: null,
				};
			}
		}
	}

	/** Runs a loop until another pass changes nothing. */
	private repeated(
		start: State,
		pass: (head: State) => {next: State | null; done: State | null},
	): Outcome {
		const outer = this.breaks;
		const breaks: State[] = [];
		this.breaks = breaks;
		this.ways.push(breaks);
		let head = start;
		let done: State | null = null;
		for (let index = 0; ; index++) {
			const traps = this.traps.size;
			const result = pass(head);
			done = join(result.done, ...breaks);
			const next = join(head, result.next, ...breaks)!;
			// A trap set in one pass can run in any state of the next.
			if (same(next, head) && this.traps.size === traps) break;
			head = index < MAX_LOOP_PASSES ? next : this.lost(next);
		}

		this.breaks = outer;
		this.ways.pop();
		return either(done);
	}

	/**
	 * Runs in a shell of its own, which a break or return can't leave, with its
	 * own traps, and then reads those.
	 */
	private isolated(run: () => Outcome): Outcome {
		const {breaks, returns, traps, fed, piped} = this;
		this.breaks = null;
		this.returns = null;
		this.traps = new Map();
		const outcome = run();
		for (const [script, state] of this.traps)
			this.isolated(() => this.script(this.parsed(script), state));
		this.breaks = breaks;
		this.returns = returns;
		this.traps = traps;
		this.fed = fed;
		this.piped = piped;
		return outcome;
	}

	private inCall(run: () => Outcome): Outcome {
		if (++this.calls > MAX_CALL_DEPTH)
			throw new UnreadableShell('a function that calls itself');
		const {breaks, returns} = this;
		const returned: State[] = [];
		this.breaks = null;
		this.returns = returned;
		this.ways.push(returned);
		const {ok, failed} = run();
		this.ways.pop();
		this.breaks = breaks;
		this.returns = returns;
		this.calls--;
		return {
			ok: join(ok, ...returned),
			failed: join(failed, ...returned),
		};
	}

	private compares(words: readonly Word[], state: State) {
		const from = this.words.length;
		this.expansions(words, state);
		for (const word of this.words.slice(from, from + words.length))
			this.compared.add(word);
	}

	/** Reads the commands that expanding `words` runs. */
	private expansions(words: readonly Word[], state: State) {
		this.words.push(...words.map(word => this.expand(word, state)));
		for (const part of words.flatMap(({parts}) => parts))
			for (const script of scriptsOf(part))
				this.isolated(() => {
					this.fed ||= part.kind === 'process';
					return this.script(script, state);
				});
	}

	private redirects(redirects: readonly Redirect[], state: State): State {
		const targets = redirects.map(({target}) => target);
		const bodies = redirects.map(({body}) => ({
			source: '',
			parts: body,
		}));
		this.expansions([...targets, ...bodies], state);
		const after = this.forget(state, setByExpanding([...targets, ...bodies]));
		if (redirects.length > 0)
			this.invocations.push({
				words: [],
				redirects: redirects.map(({op, target}) => ({
					op,
					target: this.expand(target, after),
				})),
				cwd: state.cwd,
				fed: false,
				reads: false,
				assigns: [],
				dropped: [],
			});
		return after;
	}

	private simple(node: SimpleCommand, start: State): Outcome {
		if (node.words.some(word => splitsOnIfs(word)))
			throw new UnreadableShell('words joined by an unquoted $IFS');
		const values = node.assignments.map(({value}) => value);
		this.expansions([...values, ...node.words], start);
		const state = this.redirects(
			node.redirects,
			this.forget(start, setByExpanding([...values, ...node.words])),
		);
		const readings = this.readings(node.words, state);
		for (const {given, dropped} of readings)
			this.invocations.push({
				words: given.map(({word}) => word),
				assigns: node.assignments.map(({name, value}) => ({
					name,
					value: this.expand(value, state, {assigns: true}),
				})),
				// redirects() recorded them.
				redirects: [],
				cwd: state.cwd,
				fed:
					this.fed ||
					this.refed ||
					node.redirects.some(redirect => feeds(redirect)),
				reads: this.reads || node.redirects.some(({op}) => op === '<'),
				dropped,
			});
		const outcome =
			node.words.length === 0
				? this.assignments(node, state)
				: this.command(node, readings, state);
		return node.redirects.some(redirect => mayFail(redirect))
			? {ok: outcome.ok, failed: join(outcome.failed, state)}
			: outcome;
	}

	/**
	 * The words as written, and again without each that may be empty: the shell
	 * drops an unquoted one, and the words after it move up.
	 */
	private readings(words: readonly Word[], state: State): GivenWords[] {
		let readings: GivenWords[] = [{given: [], dropped: []}];
		let empty = 0;
		for (const written of words) {
			const word = this.expand(written, state);
			const mayDrop =
				mayBeEmpty(written, word) ||
				NO_WORDS.test(written.source) ||
				(this.dropsGlobs && isPattern(written));
			// Past the limit, only the reading without any of them.
			const without = mayDrop
				? readings.slice(++empty > MAX_EMPTY ? -1 : 0)
				: [];
			const there = mayBeEmpty(written, word) ? whenNotEmpty(word) : word;
			readings = [
				...readings.map(({given, dropped}) => ({
					given: [...given, {written, word: there}],
					dropped,
				})),
				...without.map(({given, dropped}) => ({
					given,
					dropped: [...dropped, word],
				})),
			];
		}

		return readings;
	}

	/** What a program, a function or a builtin leaves behind. */
	private command(
		node: SimpleCommand,
		readings: readonly GivenWords[],
		state: State,
	): Outcome {
		// D=x f sets D for f, and in some shells after it.
		const inner = this.assignAll(node, state);
		const names = node.assignments.map(({name}) => name);
		const outcome = joinOutcomes(
			...readings.map(({given}) =>
				this.shellsOwn(given, inner, names.length > 0),
			),
		);
		return names.length === 0
			? outcome
			: {
					ok: outcome.ok && without(outcome.ok, names),
					failed: outcome.failed && without(outcome.failed, names),
				};
	}

	private assign(
		state: State,
		name: string,
		values: Values,
		/** What it stands for elsewhere, when that isn't all of `values`. */
		given = values,
	): State {
		this.given.add(name, given);
		if (!values || state.lost) return without(state, [name]);
		return {
			...state,
			variables: new Map([...state.variables, [name, values]]),
		};
	}

	private define(state: State, name: string): State {
		return this.assign(state, functionKey(name), ['']);
	}

	/** After `names` are set to what isn't known. */
	private forget(state: State, names: readonly string[]): State {
		for (const name of names) this.given.add(name, null);
		return without(state, names);
	}

	/** What is known after what isn't followed: nothing, unless it guesses. */
	private lost(state: State): State {
		return this.guesses ? state : loseAll(state);
	}

	/** Goes on after what isn't followed. */
	private lose(state: State): Outcome {
		this.exposed = true;
		return either(this.lost(state));
	}

	/** The same for a break or a return that may leave any loop or function. */
	private leaveSomewhere(state: State): Outcome {
		const lost = this.lost(state);
		for (const way of this.ways) way.push(lost);
		return either(lost);
	}

	private assignAll(
		{assignments}: SimpleCommand,
		state: State,
		substitution?: Ended,
	): State {
		let after = state;
		for (const each of assignments) {
			const values = this.assigned(each, after, substitution);
			// Whether $(mktemp) failed is known where it is used.
			const made = each.value.parts.some(part => part.kind === 'substitution');
			after = this.assign(
				after,
				each.name,
				values,
				made ? (values?.filter(value => value !== '') ?? null) : values,
			);
		}

		return after;
	}

	/** A command made only of assignments, which the shell keeps. */
	private assignments(node: SimpleCommand, state: State): Outcome {
		const runs = node.assignments.filter(({value}) =>
			value.parts.some(part => scriptsOf(part).length > 0),
		);
		const after = (substitution: Ended) =>
			this.assignAll(node, state, substitution);
		// It fails only when the last $(…) in it does.
		if (runs.length === 0) return {ok: after('either'), failed: null};
		if (runs.length === 1) return {ok: after('ok'), failed: after('failed')};
		return either(after('either'));
	}

	private assigned(
		{partial, value}: Assignment,
		state: State,
		substitution: Ended = 'either',
	): Values {
		return partial
			? null
			: this.expand(value, state, {assigns: true, substitution}).values;
	}

	private shellsOwn(
		given: readonly GivenWord[],
		state: State,
		prefixed: boolean,
	): Outcome {
		const words = given.map(({word}) => word);
		const at = programAt(words.map(({spelled}) => spelled));
		const [first] = words.slice(at);
		// An exec with no program leaves only its redirects.
		if (!first) return at > 0 ? this.lose(state) : either(state);
		const program = first.spelled;
		if (
			mayBeBuiltin(first) ||
			LIKE_ASSIGNMENT.test(program) ||
			// After a pipe only zsh takes it for its keyword.
			program === 'time'
		)
			return this.lose(state);
		const args = words.slice(at + 1);
		const argWords = given.slice(at + 1).map(({written}) => written);
		const texts: Argument[] = args.map(({values}) =>
			values?.length === 1 ? values[0]! : null,
		);

		const definitions = this.functions.get(program);
		if (
			definitions &&
			words.slice(0, at).every(({spelled}) => KEEPS_FUNCTIONS.has(spelled))
		) {
			this.called.add(program);
			// Before its definition, or after an unset -f, it isn't there.
			let after: Outcome = state.variables.has(functionKey(program))
				? {ok: null, failed: null}
				: either(state);
			for (const {body} of definitions) {
				after = joinOutcomes(
					after,
					this.inCall(() => this.node(body, state)),
				);
			}

			return after;
		}

		// zsh looks for a program where there is a command or a noglob.
		if (at > 0 && BUILTINS.has(program)) return this.lose(state);

		switch (program) {
			case 'cd':
			case 'chdir': {
				const cwd = prefixed ? null : this.moved(argWords, state);
				return {
					ok: {...state, cwd: cwd ?? (this.guesses ? state.cwd : null)},
					failed: state,
				};
			}

			case 'exit': {
				return leaves(args) ? either(null) : this.lose(state);
			}

			case 'return': {
				// Outside a function bash reports an error and goes on.
				if (!this.returns || !leaves(args)) return this.leaveSomewhere(state);
				this.returns.push(state);
				return either(null);
			}

			case 'break':
			case 'continue': {
				// break 2, or one in a function or a pipe, may leave another loop.
				if (!this.breaks || args.length > 0) return this.leaveSomewhere(state);
				this.breaks.push(state);
				return either(null);
			}

			case 'eval': {
				if (args[0]?.spelled === '--')
					throw new UnreadableShell('an eval with a --');
				const script = args.map(arg => scriptIn(arg));
				if (script.includes(null) || texts.includes(null))
					throw new UnreadableShell("an eval of words that aren't known");
				const after = this.script(this.parsed(script.join(' ')), state);
				return {
					ok: after.ok && this.lost(after.ok),
					failed: after.failed && this.lost(after.failed),
				};
			}

			case 'source':
			case '.': {
				return this.lose(state);
			}

			case 'jobs': {
				if (args.some(({values}) => values?.every(isPlainOption) !== true))
					throw new UnreadableShell('a jobs -x, which runs a command');
				break;
			}

			case 'trap': {
				return this.trap(args, state);
			}

			case 'autoload':
			case 'zmodload': {
				if (!texts.every(text => PLAIN_MODULE.test(text ?? '')))
					throw new UnreadableShell(
						`${program} changes what a later word runs`,
					);
				break;
			}

			case 'alias':
			case 'hash':
			case 'enable':
			case 'disable': {
				// These change what a later word runs.
				if (
					args.some(({spelled}) => /=|^-p/.test(spelled)) ||
					program.endsWith('able')
				)
					throw new UnreadableShell(
						`${program} changes what a later word runs`,
					);
				break;
			}

			default:
		}

		// Only a plain export leaves a variable that is followed.
		if (program === 'export' && !texts.some(text => text?.startsWith('-')))
			return either(this.exported(argWords, state));
		const set = setByBuiltin(program, texts);
		return set ? either(this.forget(state, set)) : this.lose(state);
	}

	private exported(args: readonly Word[], start: State): State {
		let state = start;
		for (const word of args) {
			const [first, ...rest] = word.parts;
			const assigns =
				first?.kind === 'text' && !first.quoted
					? /^([A-Za-z_]\w*)=(.*)$/s.exec(first.text)
					: null;
			const text = textOf(word);
			// export A{B,C}=x sets two of them.
			if (text && /^[A-Za-z_][^=[]*\{/.test(text))
				throw new UnreadableShell("a variable whose name can't be read");
			if (assigns) {
				const value: Word = {
					...word,
					parts: [{kind: 'text', text: assigns[2]!, quoted: false}, ...rest],
				};
				const name = assigns[1]!;
				// bash makes export D=/ax D=/ay of D=/a{x,y}, and reads a glob.
				const isWord = word.parts.every(
					part =>
						part.kind !== 'text' || part.quoted || !/[*?{]/.test(part.text),
				);
				state = this.assign(
					state,
					name,
					isWord ? this.assigned({name, partial: false, value}, state) : null,
				);
			} else if (!text || !/^[A-Za-z_]\w*$/.test(text)) {
				// export $(…) can set anything.
				return this.lost(state);
			}
		}

		return state;
	}

	/** Where `cd` goes, when that is a path written out in full. */
	private moved(args: readonly Word[], state: State): Values {
		const target = args.length === 1 ? textOf(args[0]!) : null;
		if (
			!target ||
			// A shell with other rules may be reading this by now.
			state.lost ||
			this.mentionsCdpath ||
			!PLAIN_BARE.test(
				args[0]!.source.replaceAll(/["']/g, '').replaceAll(' ', ''),
			) ||
			/[*?{}]/.test(target) ||
			// cd -, and zsh's cd +1, go to where the shell has been.
			/^[-+]/.test(target) ||
			target.split('/').includes('..')
		)
			return null;
		if (target.startsWith('/')) return [path.posix.normalize(target)];
		return state.cwd?.map(from => path.posix.join(from, target)) ?? null;
	}

	/** Keeps the command a trap runs, to read once its shell ends. */
	private trap(args: readonly ExpandedWord[], state: State): Outcome {
		const [first, ...signals] =
			args[0]?.spelled === '--' ? args.slice(1) : args;
		if (!first || first.spelled.startsWith('-') || signals.length === 0)
			return either(state);
		const scripts = scriptsIn(first);
		if (scripts === null)
			throw new UnreadableShell("a trap on words that aren't known");
		const parsed = scripts.flatMap(script => this.parsed(script));
		const atExit = signals.every(({spelled}) =>
			/^(?:(?:SIG)?EXIT|0)$/.test(spelled),
		);
		// zsh runs a function's EXIT trap when the function returns.
		if (this.calls > 0 || !atExit)
			this.interrupts.push(...parsed.map(({node}) => node));
		const anywhere = signals.some(
			({spelled, values}) => !values || RUNS_ANYWHERE.test(spelled),
		);
		for (const script of scripts)
			this.traps.set(
				script,
				join(
					this.traps.get(script) ?? null,
					anywhere ? this.lost(state) : state,
				)!,
			);
		// zsh keeps one set at the end of a pipe for the whole shell.
		return this.piped || !atExit ? this.lose(state) : either(state);
	}

	private expand(
		word: Word,
		state: State,
		{
			assigns = false,
			substitution = 'either',
		}: {assigns?: boolean; substitution?: Ended} = {},
	): ExpandedWord {
		let values: Values = [''];
		let spelled = '';
		let several = false;
		const append = (more: Values) => {
			if (values && more && values.length * more.length <= MAX_VALUES)
				values = values.flatMap(value => more.map(each => value + each));
			else values = null;
		};

		for (const [index, part] of word.parts.entries()) {
			switch (part.kind) {
				case 'text': {
					const isTest = part.text === '[';
					const plain = part.quoted || isTest || PLAIN_BARE.test(part.text);
					// =rm is the path of rm in zsh.
					const zshPath =
						index === 0 &&
						!part.quoted &&
						!assigns &&
						part.text.startsWith('=');
					append(
						!plain || zshPath
							? null
							: part.quoted || assigns
								? [part.text]
								: expandBraces(part.text, MAX_VALUES),
					);
					several ||= !part.quoted && !isTest && /[{*?[]/.test(part.text);
					spelled += part.text;
					break;
				}

				case 'parameter': {
					const known = this.parameter(part, state, assigns);
					append(known);
					several ||= !part.quoted && !known;
					spelled += known?.length === 1 ? known[0]! : `$${part.name}`;
					break;
				}

				case 'substitution': {
					const made = this.made(part, state, substitution);
					append(made);
					several ||= !part.quoted && !made;
					spelled += '$(…)';
					break;
				}

				case 'process': {
					append(null);
					spelled += '<(…)';
					break;
				}

				case 'opaque': {
					append(null);
					several = true;
					spelled += '${…}';
				}
			}
		}

		// bash makes $Da $Db of $D{a,b}.
		if (
			!assigns &&
			word.parts.some(part => part.kind === 'parameter' && !part.quoted) &&
			word.parts.some(
				part => part.kind === 'text' && !part.quoted && part.text.includes('{'),
			)
		) {
			values = null;
			several = true;
		}

		return {
			source: word.source,
			spelled,
			values: values && [...new Set<string>(values)],
			fromCommand: word.parts.some(
				part => part.kind === 'substitution' || part.kind === 'process',
			),
			several,
		};
	}

	private parameter(
		{name, quoted}: Extract<WordPart, {kind: 'parameter'}>,
		state: State,
		assigns: boolean,
	): Values {
		const here = state.variables.get(name) ?? null;
		const given = this.given.of(name);
		const values =
			this.guesses && !(here && given) ? (here ?? given) : union(here, given);
		if (!values || (!this.guesses && this.splitsAnywhere) || setByShell(name))
			return null;
		// bash splits an unquoted value and reads its globs; zsh doesn't.
		return !quoted && !assigns && values.some(value => !PLAIN_VALUE.test(value))
			? null
			: values;
	}

	/** The path a $(mktemp …) prints: one just made, or nothing if it failed. */
	private made(
		{script}: Extract<WordPart, {kind: 'substitution'}>,
		state: State,
		substitution: Ended,
	): Values {
		const [only, ...more] = script;
		if (
			!only ||
			more.length > 0 ||
			only.background ||
			only.node.kind !== 'simple'
		)
			return null;
		const {assignments, words, redirects} = only.node;
		if (
			assignments.length > 0 ||
			words.some(word => !isText(word)) ||
			textOf(words[0]!) !== 'mktemp' ||
			this.functions.has('mktemp') ||
			// It may be another mktemp by now.
			this.sets.has('PATH') ||
			// With its output sent away it prints nothing.
			redirects.some(
				({op, descriptor, target}) =>
					descriptor !== '2' ||
					!/^>&?$/.test(op) ||
					!['/dev/null', '1'].includes(target.source),
			)
		)
			return null;
		const paths = this.tempPaths(
			words.slice(1).map(word => this.expand(word, state)),
			state,
		);
		if (!paths) return null;
		if (substitution === 'ok') return paths;
		return substitution === 'failed' ? [''] : [...paths, ''];
	}

	private tempPaths(args: readonly ExpandedWord[], state: State): Values {
		let directory: string | null = null;
		let inTemp = false;
		let template: string | null = null;
		for (let index = 0; index < args.length; index++) {
			const [arg = null] = args[index]!.values ?? [];
			if (arg === null) return null;
			if (/^(?:-[dqu]+|--(?:directory|quiet|dry-run))$/.test(arg)) continue;
			if (arg === '-t' || arg === '--tmpdir') {
				inTemp = true;
			} else if (arg === '-p') {
				directory = args[++index]?.values?.[0] ?? null;
				if (!directory) return null;
			} else if (arg.startsWith('--tmpdir=')) {
				directory = arg.slice('--tmpdir='.length);
			} else if (arg.startsWith('-') || template !== null) {
				return null;
			} else {
				template = arg;
			}
		}

		if (template !== null && !inTemp && directory === null) return [template];
		if (template?.includes('/')) return null;
		const temps =
			directory === null
				? (state.variables.get('TMPDIR') ??
					(this.mentionsTmpdir || this.options.tempDir === null
						? null
						: [this.options.tempDir]))
				: [directory];
		return (
			temps?.map(temp => path.posix.join(temp, template ?? 'tmp.XXXXXXXXXX')) ??
			null
		);
	}
}

const EMPTY: State = {
	variables: new Map(),
	lost: false,
	cwd: null,
};

/** A loop word's values, unless a glob makes them file names. */
const literalValues = ({values}: ExpandedWord): Values =>
	values?.some(value => /[*?[]/.test(value)) ? null : values;

/** The text an expansion may put in a script, when it can end a command. */
const DEFAULT_COMMAND = /\$\{[^}]*?[-=+?][^}]*[;&|<>()\n]/;

/**
 * Each command a word may be to another shell that reads it as one, or null
 * when a command makes part of it. A variable that isn't known stays a $NAME.
 */
export function scriptsIn({
	source,
	values,
	spelled,
	fromCommand,
}: ExpandedWord): readonly string[] | null {
	if (fromCommand) return null;
	// "rm -rf $D" deletes nothing when D may also be empty.
	if (values)
		return values.filter(
			value =>
				!/\brm(?:\s+-\w+)*\s+$/.test(value) ||
				!values.some(other => other !== value && other.startsWith(value)),
		);
	// "echo ${x:-; rm y}" gives the shell that reads it a command of its own.
	return DEFAULT_COMMAND.test(source) ? null : [spelled];
}

/** The one command a word is. */
function scriptIn(word: ExpandedWord): string | null {
	const scripts = scriptsIn(word);
	return scripts?.length === 1 ? scripts[0]! : null;
}

/** `nested`: whether it is in the text of an eval or a trap. */
export type Heredoc = {text: string; nested: boolean};

/** What a command that could be read may do. */
export type ReadCommand = {
	invocations: readonly Invocation[];
	/** The same, as if what isn't followed changed nothing. */
	guesses: readonly Invocation[];
	/** Every word in it, the ones only a loop or a test reads too. */
	words: readonly ExpandedWord[];
	/** Every variable it may set by name. */
	sets: ReadonlySet<string>;
	/** The functions it defines, which run in place of a program of that name. */
	functions: readonly string[];
	heredocs: readonly Heredoc[];
	/** Those of `words` that a test or a case only compares. */
	compared: ReadonlySet<ExpandedWord>;
};

export type Reading =
	| ({kind: 'read'} & ReadCommand)
	| {kind: 'unreadable'; reason: string};

/** Follows a script until every value a variable is given is known at its start. */
function walked(
	command: string,
	script: Script,
	options: WalkOptions,
	guesses: boolean,
): Walker {
	const given = new GivenValues(guesses);
	for (let reading = 1; ; reading++) {
		given.grew = false;
		const walker = new Walker(command, options, given, guesses);
		walker.walk(script);
		if (!given.grew) return walker;
		given.settles = reading >= MAX_READINGS;
	}
}

/**
 * Every command the shell can run for `command`, more than once where it can
 * run in more than one state, or why it can't be followed.
 */
export function invocationsOf(command: string, options: WalkOptions): Reading {
	try {
		const script = parseShell(command);
		const walker = walked(command, script, options, false);
		return {
			kind: 'read',
			invocations: walker.invocations,
			guesses: walked(command, script, options, true).invocations,
			words: walker.words,
			sets: walker.sets,
			functions: [...walker.functions.keys()],
			heredocs: walker.heredocs,
			compared: walker.compared,
		};
	} catch (error) {
		if (error instanceof UnreadableShell)
			return {kind: 'unreadable', reason: error.message};
		// Nested or chained past the stack.
		if (error instanceof RangeError)
			return {kind: 'unreadable', reason: 'too deep to follow'};
		throw error;
	}
}
