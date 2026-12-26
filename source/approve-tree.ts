// The approval rules over a parsed command: every program it can run, with
// what its words can be by then. What the parser or the walk can't follow is
// held, and so is a target or a socket with any value outside the space.

import path from 'node:path';
import {
	extracts,
	gitDirectory,
	HERE,
	LinkRecorder,
	makesLinks,
	valuesAfter,
	WrittenLinks,
} from './approve-links.ts';
import {
	isState,
	namesState,
	onlyQuotes,
	leavesStateAlone,
	onlyReads,
	StateUse,
	writtenAboutState,
	takesPatterns,
} from './approve-state.ts';
import {
	approve,
	approvedPlace,
	ASSIGNMENT,
	below,
	CONFIG_NAMES,
	DELETES,
	entersLink,
	GIT_ELSEWHERE,
	gitSubcommand,
	globsThroughLinks,
	hardStop,
	hold,
	invocationStart,
	isAgentConfig,
	isIsolatedSocket,
	KILL,
	mayClimb,
	movesBranch,
	namesConfigAnywhere,
	namesHardStop,
	pastRtk,
	programIn,
	placeOf,
	programName,
	pushToMain,
	QKILL,
	resolveReal,
	RUNS_INPUT,
	SHARED_GIT,
	SHELL,
	shellScriptAt,
	TMUX,
	TMUX_RUNS,
	TYPES_INTO,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-rules.ts';
import {DECLARES} from './shell-builtins.ts';
import {runsSubscript} from './shell-parser.ts';
import {bare, unescaped, unquoted} from './shell-quote.ts';
import {
	invocationsOf,
	scriptsIn,
	type ExpandedWord,
	type Invocation,
	type Values,
} from './shell-walk.ts';

const MAX_NESTING = 5;
/** How many programs may each run the next: strace nice bash …. */
const MAX_CHAIN = 10;
/** Where a command with one of these runs is no longer where it started. */
const MOVES = /\b(?:cd|chdir|popd|pushd)\b|\benv\b.*\s-C|\s-execdir\b/;
/** How many places links may lead one write to. */
const MAX_LINKS = 200;

/** What xargs and parallel add to a command from their input. */
const FROM_INPUT: ExpandedWord = {
	source: '…',
	spelled: '$input',
	values: null,
	fromCommand: false,
	several: true,
};

// Programs that only read their arguments, or take them as text: a word in
// them that names rm or tmux runs nothing.
const TAKES_TEXT = new Set([
	'[',
	'acli',
	'ag',
	'apt',
	'basename',
	'bat',
	'bd',
	'brew',
	'cat',
	'cd',
	'chmod',
	'claude',
	'cmp',
	'cut',
	'declare',
	'diff',
	'dirname',
	'du',
	'echo',
	'egrep',
	'export',
	'fgrep',
	'file',
	'gh',
	'git',
	'glab',
	'grep',
	'head',
	'jq',
	'less',
	'local',
	'ls',
	'man',
	'mkdir',
	'pacman',
	'pappardelle',
	'printf',
	'ps',
	'pgrep',
	'read',
	'readlink',
	'realpath',
	'rg',
	'set',
	'sha256sum',
	'shellcheck',
	'source',
	'stat',
	'tail',
	'test',
	'tldr',
	'tr',
	// The walk follows what a trap runs.
	'trap',
	'type',
	'wc',
	'whereis',
	'which',
	'yq',
	'.',
]);
const ONLY_LOOKS_UP = new Set(['type', 'which', 'whereis']);
const READS_INPUT = new Set(['xargs', 'parallel']);
/** What rex does to a terminal or a session: rex send-key, rex block close. */
const REX_ACTS =
	/^(?:(?:block |session |window )?(?:send-key|send|kill|close)|server (?:stop|uninstall))\b/;
const REX_GROUPS = new Set(['block', 'session', 'window', 'server']);
const REX_TAKES_VALUE = /^(?:-\w*[SC]|--(?:server|client|timeout|color))$/;
/** A script that gives rex another server, or sources a file that may. */
const MOVES_REX =
	/\b(?:REX_SERVER|XDG_RUNTIME_DIR|HOME)=["']?(?:unix:\/\/)?\/tmp\/(?!tmux-)|(?:^|[;&|('"\n]|\b(?:then|do|else))\s*(?:source|\.)\s+[^\s;&|]/;
/** Code that may make a link: symlinkSync(…), os.symlink(…), system("ln …"). */
const CODE_LINKS =
	/symlink|hardlink_to|ln_s|\bln\b|\blink(?:Sync)?\b|extractall|unpack_archive/;
/** The options that take code: node -e, python3 -c, perl -pe. */
const CODE_OPTION = /^(?:-\w*[ceEp]|--(?:eval|print))$/;
/** What git, gh and others open a file to edit with, and its value. */
const EDITOR_SET =
	/^(?:GIT_EDITOR|GIT_SEQUENCE_EDITOR|GH_EDITOR|VISUAL|EDITOR)=(.+)$/s;
/** Take code of their own as an argument, besides the interpreters. */
const TAKES_CODE = /^(?:psql|sqlite3|mysql|[gm]?awk|sed)$/;
// Of the programs in TAKES_TEXT, those that write files they are given.
const WRITES_OPTION = new Set(['gh', 'git', 'glab']);
const WRITES_IN_PLACE = /^(?:-[A-Za-z]*i|--in-?place)/;
const READERS = new Set([
	'awk',
	'fd',
	'gawk',
	'mawk',
	'md5sum',
	'nl',
	'od',
	'sed',
	'sha1sum',
	'sort',
	'strings',
	'tac',
	'tree',
	'yq',
]);
const EDITORS = new Set(['vi', 'vim', 'nvim', 'ex', 'ed', 'emacs']);
/** Change the files they are given, and put them where the last one says. */
const MOVES_FILES = new Set(['mv', 'ln']);
/** Take where from and where to by their place in the arguments. */
const COPIES = new Set(['cp', 'install', 'ln', 'mv', 'rsync', 'scp']);
/** Write only their last argument, or the directory an option names. */
const WRITES_LAST = new Set(['cp', 'install', 'rsync', 'scp']);
// tmux commands that keep another command to run later.
const KEEPS_COMMAND = /^set-h[\w-]*$/;

type Surroundings = {
	/** Each place the command may start in; null when that isn't known. */
	cwd: Values;
	/** Whether its input is a pipe, a heredoc or another command. */
	fed?: boolean;
	depth?: number;
};

/** What is known of the whole command while a part of it is checked. */
type Whole = {
	/** As written, for what its environment can hold. */
	command: string;
	/**
	 * Where it begins: the worktree when no record says, as an agent's prompt
	 * nearly always does.
	 */
	start: Values;
	links: WrittenLinks;
	state: StateUse;
	/** The functions it defines, any of which may have a reader's name. */
	functions: Set<string>;
	/** The tmux kill it quotes in a search or a message, wherever that is. */
	kill: string | undefined;
	/** What the first reading finds, for the second to judge by. */
	found: {links: LinkRecorder; state: StateUse; kill?: string} | null;
};

export async function checkTree(
	command: string,
	policy: ApprovalPolicy,
	surroundings: Surroundings,
): Promise<ApprovalVerdict> {
	const real = new Map<string, Promise<string>>();
	const once: ApprovalPolicy = {
		...policy,
		async realpath(target) {
			const found = real.get(target) ?? policy.realpath(target);
			real.set(target, found);
			return found;
		},
	};
	const found: NonNullable<Whole['found']> = {
		links: new LinkRecorder(once),
		state: new StateUse(),
	};
	const whole: Whole = {
		command,
		start:
			surroundings.cwd || !policy.worktree || MOVES.test(command)
				? null
				: [policy.worktree],
		links: new WrittenLinks(once),
		state: new StateUse(),
		functions: new Set(),
		kill: undefined,
		found,
	};
	const verdict = await checkScript(command, once, whole, surroundings);
	if (
		verdict.kind === 'hold' ||
		(found.links.none && !found.state.named && !found.kill)
	)
		return verdict;
	// Again, now that every link it can make, every mention of the state and a
	// kill it quotes are known, whichever part runs first.
	const links = await found.links.finish();
	return checkScript(
		command,
		once,
		{...whole, links, state: found.state, kill: found.kill, found: null},
		surroundings,
	);
}

async function checkScript(
	command: string,
	policy: ApprovalPolicy,
	whole: Whole,
	{cwd, fed = false, depth = 0}: Surroundings,
): Promise<ApprovalVerdict> {
	if (depth > MAX_NESTING)
		return hold('shells inside shells, too deep to read');
	const reading = invocationsOf(command, {
		cwd,
		fed,
		tempDir: policy.roots[0] ?? null,
	});
	if (reading.kind === 'unreadable')
		return hold(`it can't be read for certain: ${reading.reason}`);

	// What it can run, and what it would if nothing unread changed a value.
	const invocations = [...reading.invocations, ...reading.guesses];
	const texts = reading.words.map(({source, spelled, values}) => ({
		source,
		all: [unescaped(source), spelled, ...(values ?? [])],
		read: [spelled, ...(values ?? [])],
	}));
	const config = texts.find(({all}) =>
		all.some(text => redirectsToConfig(bare(text))),
	);
	if (config)
		return hold(`${config.source} writes agent configuration when it runs`);
	// watch echo x '>' .mcp.json joins its words into a script.
	const joined = invocations
		.map(({words}) => words.map(word => mayRead(word)[0]).join(' '))
		.find(
			text => redirectsToConfig(bare(text)) || redirectsToState(bare(text)),
		);
	if (joined)
		return hold(`${joined} may write agent configuration or ${STATE}`);
	const subscript = texts.find(({read}) =>
		read.some(text => runsSubscript(text)),
	);
	if (subscript)
		return hold(`${subscript.source} has a subscript that runs a command`);
	// rg kill-server source > x.sh; sh x.sh
	const kill =
		whole.kill ?? invocations.map(({words}) => quotedKill(words)).find(Boolean);
	if (kill && whole.found) whole.found.kill = kill;
	if (kill && invocations.some(each => keepsOutput(each)))
		return hold(`${kill} in a command that passes it on, which may run it`);
	// echo 'rm -rf ~/.pappardelle' > x.sh
	const script = invocations
		.map(({words}) => writtenAboutState(words))
		.find(Boolean);
	if (script && invocations.some(each => keepsOutput(each)))
		return hold(`${script.source} may be a script that writes ${STATE}`);
	// strace $(git log -1 --format=%s), and a bd that isn't the known one.
	if (kill && invocations.some(each => takesOutput(each)))
		return hold(`${kill} in text another program may be given`);
	if (kill && SETS_PATH.test(unquoted(whole.command)))
		return hold(`${kill} given to a program that PATH may change`);
	// git log -1 --format=%B --output=x; sh x
	const runs = kill && invocations.find(each => runsFile(each));
	if (runs)
		return hold(
			`${kill} in a command that also runs a script, which may be it`,
		);
	const listed = new Set(
		invocations.flatMap(({words, assigns, redirects}) =>
			[
				...words,
				...assigns.map(({value}) => value),
				...redirects.map(({target}) => target),
			].map(({source}) => source),
		),
	);
	const unlisted = reading.words.find(
		word =>
			!listed.has(word.source) && !reading.compared.has(word) && killIn(word),
	);
	if (unlisted)
		return hold(`${killIn(unlisted)} in a word that a program may be given`);
	const arrays = [
		...reading.words.map(({source}) => source),
		...invocations.flatMap(({assigns}) =>
			assigns.map(({name, value}) => `${name}=${value.source}`),
		),
	];
	for (const source of new Set(arrays)) {
		const verdict = await checkArray(source, policy, whole, depth);
		if (verdict.kind === 'hold') return verdict;
	}

	// The shell this script is for may write a heredoc to a file and run it.
	for (const {text, nested} of reading.heredocs) {
		if (depth === 0 && !nested) continue;
		const stopped = KILL.exec(text)?.[0];
		if (stopped)
			return hold(`${stopped} in a script's heredoc, which it may run`);
		if (!namesIn(text).some(name => runsWhenNamed(name))) continue;
		const verdict = await checkScript(text, policy, whole, {
			cwd,
			depth: depth + 1,
		});
		if (verdict.kind === 'hold') return verdict;
	}

	whole.found?.state.add(reading);
	for (const name of reading.functions) whole.functions.add(name);
	const checked = new Set<string>();
	for (const invocation of invocations) {
		// A loop runs the same command in the same state more than once.
		const seen = JSON.stringify(invocation);
		if (checked.has(seen)) continue;
		checked.add(seen);
		const verdict = await new Check(policy, whole, invocation, depth).run();
		if (verdict.kind === 'hold') return verdict;
	}

	return approve;
}

/** Judges an array as a command, since strace "${a[@]}" runs it as one. */
async function checkArray(
	source: string,
	policy: ApprovalPolicy,
	whole: Whole,
	depth: number,
): Promise<ApprovalVerdict> {
	const [, name, elements] = /^([A-Za-z_]\w*)\+?=\((.*)\)$/s.exec(source) ?? [];
	// {git,push} is a git push.
	const names = namesIn(elements?.replaceAll(/[{},]/g, ' ') ?? '');
	if (!elements || !names.some(each => runsWhenNamed(each))) return approve;
	// One that nothing else names, or could name, runs nothing.
	const command = unquoted(whole.command);
	const mentions = command.match(new RegExp(`\\b${name}\\b`, 'g')) ?? [];
	if (mentions.length === 1 && !/\$\{[!(]/.test(command)) return approve;
	// Its line breaks end nothing, and a comment would hide what follows them.
	if (elements.includes('#'))
		return hold(`${source}, an array that can't be read`);
	return checkScript(elements.replaceAll('\n', ' '), policy, whole, {
		cwd: null,
		depth: depth + 1,
	});
}

class Check {
	private readonly cwd: Values;

	constructor(
		private readonly policy: ApprovalPolicy,
		private readonly whole: Whole,
		private readonly invocation: Invocation,
		private readonly depth: number,
	) {
		this.cwd = invocation.cwd;
	}

	/** The same checks for a command that can run in any directory. */
	private get anywhere(): Check {
		return new Check(
			this.policy,
			this.whole,
			{...this.invocation, cwd: null},
			this.depth,
		);
	}

	async run(): Promise<ApprovalVerdict> {
		const {words, redirects, assigns} = this.invocation;
		for (const {op, target} of redirects) {
			const kill = killIn(target);
			if (kill) return hold(`${kill} in a redirect, for a program to run`);
			if (!op.includes('>')) continue;
			// 2>&1 and >&- name no file.
			if (op.endsWith('&') && /^(?:\d+|-)$/.test(target.spelled)) continue;
			const verdict = await this.writes([target], 'a redirect');
			if (verdict.kind === 'hold') return verdict;
			const state = await this.writesState([target], 'a redirect');
			if (state.kind === 'hold') return state;
			const outside = await this.writesOutside([target], 'a redirect');
			if (outside.kind === 'hold') return outside;
		}

		const spelled = words.map(word => word.spelled);
		if (
			ONLY_LOOKS_UP.has(spelled[0] ?? '') ||
			(spelled[0] === 'command' && /^-[vV]$/.test(spelled[1] ?? ''))
		)
			return approve;
		const start = invocationStart(spelled);
		// EDITOR='tmux kill-server' git commit runs it.
		const carried = [
			...assigns,
			...words.slice(0, start).map(value => ({name: value.source, value})),
		].find(({value}) => killIn(value));
		if (carried)
			return hold(
				`${killIn(carried.value)} in ${carried.name}, for a program to run`,
			);
		const set = [
			...assigns,
			...words.flatMap(value => {
				const [name] = ASSIGNMENT.exec(value.spelled) ?? [];
				return name
					? [{name: name.slice(0, -1), value: past(value, name.length)}]
					: [];
			}),
		];
		const runs = set.find(({name, value}) => runsItsValue(name, value));
		if (runs) return hold(`${runs.name} is set, which the shell may run`);
		const shell = set.find(
			({name, value: {values, spelled}}) =>
				RUN_BY_OTHERS.test(name) &&
				!EDITOR_SET.test(`${name}=x`) &&
				(values ?? [spelled]).some(each => RUNS_INPUT.test(programName(each))),
		);
		if (shell)
			return hold(`${shell.name} is a shell, which runs what it is given`);
		const wrappers = spelled.slice(0, start);
		const moved = wrappers.some(word => MOVES_FIRST.test(word));
		// env -C ~/.pappardelle x, flock ~/.pappardelle/x, script -O ~/….
		const wrapped = words
			.slice(0, start)
			.find(word => !ASSIGNMENT.test(word.spelled) && this.mayBeState(word));
		if (wrapped)
			return hold(`${wrappers[0]} is given ${wrapped.source}, ${MAYBE_STATE}`);
		const at: Check = moved ? this.anywhere : this;
		if (splitsMore(words.slice(0, start), words.length > start))
			return hold("env -S, whose words can't be read");
		const wraps = [
			...words.slice(0, start).map(word => envScript(word)),
			// script -c 'X=1 rm y' runs it: env's own X='1 rm y' is only a value.
			...(wrappers.every(word => /^(?:env$|-|\w+=)/.test(programName(word))) &&
			!wrappers.some(word => ENV_SPLITS.test(word))
				? []
				: words
						.slice(0, start)
						.filter(({spelled}) => ASSIGNMENT.test(spelled))
						.flatMap(word => scriptsIn(word) ?? [word.spelled])),
			// EDITOR='rm x' git commit runs it.
			...set
				.filter(
					({name, value}) =>
						// An editor is given a file, not this command's input.
						!EDITORS.has(value.spelled) && RUN_BY_OTHERS.test(name),
				)
				.flatMap(({value}) => scriptsIn(value) ?? [value.spelled]),
		];
		const verdict = await at.scripts(wraps.filter(script => script !== null));
		if (verdict.kind === 'hold') return verdict;
		const edited = await at.editors(words.slice(0, start + 1));
		if (edited.kind === 'hold') return edited;
		const program = words.slice(start);
		// They join their words into a script: watch ls ';' rm x.
		if (
			program.length > 0 &&
			wrappers.some(word => /^(?:parallel|watch)$/.test(programName(word)))
		) {
			const verdict = await at.scripts([
				program.map(({spelled}) => spelled).join(' '),
			]);
			if (verdict.kind === 'hold') return verdict;
		}

		return at.program(
			wrappers.some(word => READS_INPUT.has(programName(word)))
				? [...withInput(program, placeholder(wrappers)), FROM_INPUT]
				: program,
		);
	}

	/** The editors it sets, each run on a file whose text the agent wrote. */
	private async editors(
		before: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		const {assigns, words, cwd} = this.invocation;
		const settings = [
			...assigns.map(({name, value}) => ({
				spelled: `${name}=${value.spelled}`,
				values: value.values?.map(each => `${name}=${each}`) ?? null,
			})),
			...(DECLARES.has(programName(before.at(-1)?.spelled ?? ''))
				? words
				: before),
		];
		for (const {spelled, values} of settings) {
			if (!values && EDITOR_SET.test(spelled))
				return hold("an editor that can't be read");
			for (const value of values ?? []) {
				const editor = EDITOR_SET.exec(value)?.[1];
				if (!editor) continue;
				// Its own shell gives it the file as $1.
				if (/[$`<#]/.test(editor)) return hold("an editor that can't be read");
				const verdict = await checkScript(
					edits(editor),
					this.policy,
					this.whole,
					{
						cwd,
						depth: this.depth + 1,
					},
				);
				if (verdict.kind === 'hold') return verdict;
			}
		}

		return approve;
	}

	/** Checks a program and its arguments, past any wrapper. */
	private async program(
		given: readonly ExpandedWord[],
		chain = 0,
	): Promise<ApprovalVerdict> {
		const words = pastRtk(given);
		const [first, ...args] = words;
		if (!first) return approve;
		if (chain > MAX_CHAIN) return hold('too many programs that run another');
		const spelled = words.map(word => word.spelled);
		const name = programName(first.spelled);
		const stopped = hardStop(spelled);
		if (stopped) return hold(stopped);
		// r{m,} and /bin/r[m] run rm.
		if (first.several && /[{*?]|\[./.test(first.spelled.replace('${…}/', '')))
			return hold("the program it runs can't be read");
		// watch 'cd /x; rm y' runs its argument as a script.
		if (/\s/.test(first.spelled.trim()))
			return this.scripts([spelled.join(' ')]);
		if (name === 'qkill') return hold(QKILL);
		if (movesBranch(spelled))
			return hold('it moves a branch on GitHub directly');
		if (runsItsInput(name, args, this.invocation.fed))
			return hold(`${name} runs a script from its input`);
		// qenv NAME source file
		const [reads, sourced] = name === 'qenv' ? args.slice(1) : words;
		if (
			/^(?:source|\.)$/.test(reads?.spelled ?? '') &&
			sourced &&
			(sourced.fromCommand ||
				(!sourced.values && (this.invocation.fed || this.invocation.reads)) ||
				(sourced.values ?? [sourced.spelled]).some(
					// -- and -p dir come before the file.
					value => value.startsWith('-') || STDIN.test(path.normalize(value)),
				))
		)
			return hold(`${reads!.spelled} runs a script made by another command`);

		// bash -c's script is checked as one of its own.
		const script = shellScriptAt(spelled);
		const kill = args.find(
			(word, index) => index + 1 !== script && killIn(word),
		);
		const quoted = !this.isFunction(first) && onlyQuotes(first.spelled, args);
		if (kill && !quoted && !TMUX.has(name))
			return hold(`${killIn(kill)} given to ${name}, which may run it`);

		const own = await this.ownRules(name, words, chain);
		if (own.kind === 'hold') return own;
		// GIT_WORK_TREE and GIT_DIR put its files somewhere else.
		const elsewhere =
			name === 'git' && GIT_ELSEWHERE.test(unquoted(this.whole.command));
		// ln -s $X l is not ln -s l: the reading with $X there records it.
		if (
			!COPIES.has(name) ||
			this.invocation.dropped.every(({values}) => values)
		)
			await this.whole.found?.links.add(words, elsewhere ? null : this.runsIn);
		const files = filesWritten(name, args);
		const written = await this.writes(files, name);
		if (written.kind === 'hold') return written;
		const state = await this.state(words, files);
		if (state.kind === 'hold') return state;
		const outside = await this.writesOutside(
			!this.isFunction(first) && onlyReads(first.spelled, args) ? [] : files,
			name,
		);
		return outside.kind === 'hold' ? outside : this.inner(name, words, chain);
	}

	/** Whether a program is a file an agent could have put there: ./bd. */
	private isLocal(program: string): boolean {
		const {worktree, roots} = this.policy;
		return (
			program.includes('/') &&
			(!program.startsWith('/') ||
				[...(worktree ? [`${worktree}/`] : []), ...roots].some(root =>
					program.startsWith(root),
				))
		);
	}

	/** cat() { ./x; }; cat y runs ./x. */
	private isFunction({spelled}: ExpandedWord): boolean {
		return this.whole.functions.has(spelled);
	}

	/** Holds a program that may write Pappardelle's own state. */
	private async state(
		words: readonly ExpandedWord[],
		files: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		const [first, ...args] = words;
		const program = first!.spelled;
		const name = programName(program);
		const {state} = this.whole;
		const here = this.cwd?.some(at => isState(at)) ?? false;
		const replaced = this.isFunction(first!);
		const patterns = !replaced && takesPatterns(program, args);
		const near =
			here || state.named || words.some(word => namesState(word, patterns));
		if (near && !replaced && onlyReads(program, args)) {
			const changed =
				state.loads ?? (name === 'sqlite3' ? await this.sqliteConfig() : null);
			return changed
				? hold(`${name} reads ${STATE}, and ${changed} can make it write`)
				: approve;
		}

		// What these run is checked as a command of its own.
		if (name === 'qenv' && args.length > 1) {
			const run = pastRtk(args.slice(1));
			const program = programName(run[0]!.spelled);
			return this.state(run, filesWritten(program, run.slice(1)));
		}

		const script = shellScriptAt(words.map(word => word.spelled));
		const writesOnly = WRITES_ONLY.has(name);
		const verdict = await this.writesState(
			script === null ? (writesOnly ? optionsLast(args) : files) : [],
			name,
			{surely: writesOnly},
		);
		if (verdict.kind === 'hold' || !near || writesOnly) return verdict;
		const given = words
			.slice(0, script ?? undefined)
			.find(word => this.mayBeState(word));
		if (given) return hold(`${name} is given ${given.source}, ${MAYBE_STATE}`);
		if (script !== null)
			return this.invocation.reads
				? hold(`${name} may be fed a path in ${STATE}`)
				: approve;
		if (name === 'cd')
			return args[0]?.spelled === '-'
				? hold(`cd is given -, ${MAYBE_STATE}`)
				: approve;
		if (state.variable)
			return hold(`${name} may read ${state.variable}, which names ${STATE}`);
		if (here) return hold(`${name} runs in ${STATE}`);
		if (!replaced && !leavesStateAlone(program, args))
			return hold(`${name} may run a script, which may write ${STATE}`);
		return this.invocation.fed || this.invocation.reads
			? hold(`${name} may be fed a path in ${STATE}`)
			: approve;
	}

	/** The file sqlite3 runs commands from before its arguments, if there is one. */
	private async sqliteConfig(): Promise<string | null> {
		for (const name of ['.sqliterc', '.config/sqlite3/sqliterc']) {
			const config = `${this.policy.home}/${name}`;
			if (await this.policy.realpath(config).catch(() => null)) return config;
		}

		return null;
	}

	/** Whether a word names the state, or can be anything once the command does. */
	private mayBeState(word: ExpandedWord): boolean {
		return (
			namesState(word) ||
			(this.whole.state.named &&
				!word.values &&
				!/^~[\w./-]*$/.test(word.spelled))
		);
	}

	/**
	 * Holds when one of the files written is the state's, or may be. `surely`:
	 * whether `words` are files, not only words that may name one.
	 */
	private async writesState(
		words: readonly ExpandedWord[],
		what: string,
		{surely = true} = {},
	): Promise<ApprovalVerdict> {
		for (const word of words) {
			const held = hold(
				`${what} ${what === 'a redirect' ? 'writes' : 'is given'} ${word.source}, ${MAYBE_STATE}`,
			);
			if (this.mayBeState(word)) return held;
			const values = word.values?.filter(value => value !== '') ?? [];
			const paths = this.absolute(values);
			if (!paths && surely && this.whole.state.named) return held;
			for (const target of paths ?? [])
				// Through a link, the real path is written.
				if (isState(target) || isState(await resolveReal(target, this.policy)))
					return held;
		}

		return approve;
	}

	/**
	 * Holds a write outside the space once the command names the state: a
	 * reader may run what it finds there, as git does from ~/.gitconfig.
	 */
	private async writesOutside(
		words: readonly ExpandedWord[],
		what: string,
	): Promise<ApprovalVerdict> {
		if (!this.whole.state.named) return approve;
		const {worktree, roots} = this.policy;
		const inside = [...(worktree ? [worktree] : []), ...roots, '/dev'];
		for (const {source, spelled, values} of words) {
			const written = values ?? [
				spelled.replace(/^~(?=\/|$)/, this.policy.home),
			];
			for (const target of this.absolute(written) ?? []) {
				const real = await resolveReal(target, this.policy);
				if (!inside.some(root => real === root || below(real, root) !== null))
					return hold(
						`${what} writes ${source}, outside the space, in a command that names ${STATE}`,
					);
			}
		}

		return approve;
	}

	/** The rules for the programs that have some of their own. */
	private async ownRules(
		name: string,
		words: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
		const args = words.slice(1);
		if (name === 'git') return this.git(words);
		if (TMUX.has(name)) return this.tmux(name, words);
		if (name === 'rex') return this.rex(args);
		if (DELETES.has(name)) return this.deletes(name, args);
		if (name === 'find') return this.finds(args, chain);
		// It joins its words into a script too: ssh h ls ';' rm x.
		if (name === 'ssh' && args.some(({spelled}) => /^[;&|<>()]/.test(spelled)))
			return this.anywhere.scripts([
				args.map(({spelled}) => spelled).join(' '),
			]);
		if (EDITORS.has(name))
			// :!cmd runs cmd.
			return this.anywhere.scripts(
				args.flatMap(({spelled}) => spelled.split('!').slice(1)),
			);
		return name === 'gio' && args[0]?.spelled === 'trash'
			? this.deletes('gio trash', args.slice(1))
			: approve;
	}

	private async git(words: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const spelled = words.map(word => word.spelled);
		for (const from of this.cwd ?? [null]) {
			const pushed = pushToMain(spelled, this.policy, from);
			if (pushed) return hold(pushed);
		}

		const rest = gitSubcommand(spelled);
		const [sub = ''] = rest;
		const [subWord, actionWord] = words.slice(words.length - rest.length);
		const subs = subWord?.values;
		if (
			rest.length > 0 &&
			(!subs || (subs.length > 1 && subs.some(each => GIT_CHECKED.test(each))))
		)
			return hold("a git command that can't be read");
		const shared = SHARED_GIT[sub];
		if (shared && actionWord) {
			const {values, source} = actionWord;
			if (!values || values.some(value => shared.has(value)))
				return hold(`git ${sub} ${source} reaches state every space shares`);
		}
		if (
			sub === 'send-pack' ||
			(sub === 'subtree' && !/^(?:add|merge|pull|split)$/.test(rest[1] ?? ''))
		)
			return hold(`git ${sub}, which can push to any branch`);
		if (sub === 'push') {
			if (GIT_ELSEWHERE.test(unquoted(this.whole.command)))
				return hold("a push from another repository's git directory");
			// A='origin main'; git push $A is a push to main in bash.
			const unread = words.find(word => word.several);
			if (unread)
				return hold(`a push with ${unread.source}, which can't be read`);
			for (const from of gitDirectory(words, this.cwd) ?? []) {
				const link = await this.whole.links.reach(from, true, {named: true});
				if (link)
					return hold(
						`a push through ${link}, which the command may make a link`,
					);
			}
		}

		return this.anywhere.scripts(gitScripts(spelled, rest));
	}

	private async scripts(scripts: readonly string[]): Promise<ApprovalVerdict> {
		for (const script of scripts) {
			const verdict = await checkScript(script, this.policy, this.whole, {
				cwd: this.cwd,
				fed: this.invocation.fed,
				depth: this.depth + 1,
			});
			if (verdict.kind === 'hold') return verdict;
		}

		return approve;
	}

	/** Commands in the arguments of a program: bash -c '…', strace rm …. */
	private async inner(
		name: string,
		words: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
		const spelled = words.map(word => word.spelled);
		const at = shellScriptAt(spelled);
		if (at !== null) {
			const scripts = words[at] ? scriptsIn(words[at]) : null;
			if (scripts === null)
				return hold(`${name} -c runs a script that can't be read`);
			// bash -T -c '…' runs a DEBUG trap in subshells too.
			const options = spelled.slice(1, at).join(' ');
			return (/(?:^|\s)-\w*T|functrace|extdebug/.test(options) ||
				/\b(?:SHELL|BASH)OPTS=/.test(this.whole.command)) &&
				scripts.some(script => /\btrap\b/.test(script))
				? hold(`${name} runs a trap in subshells too`)
				: this.scripts(scripts);
		}

		if (takesText(name, spelled) && !this.isLocal(spelled[0]!)) return approve;
		// tmux -c, uv --directory: programs that run another can move it first.
		const {anywhere} = this;
		// qenv NAME tmux … was checked as that tmux.
		const from = name === 'qenv' && spelled[2] === 'tmux' ? 3 : 1;
		const texts = words.flatMap((word, index) =>
			(index < from ? [] : mayRead(word)).map(text => ({
				index,
				text,
				rest: [
					{...word, spelled: text, values: [text]},
					...words.slice(index + 1),
				],
			})),
		);
		for (const {index, text, rest} of texts) {
			const isCode =
				CODE_OPTION.test(spelled[index - 1] ?? '') || /^-[ceE]./.test(text);
			const isScript = /\s/.test(text.trim());
			const named = programName(text);
			const code =
				TAKES_CODE.test(name) ||
				(RUNS_INPUT.test(name) && !name.endsWith('sh'));
			// python3 -c 'import os; os.symlink(a, b)', deno eval '…'
			if (
				(isCode && CODE_LINKS.test(text)) ||
				(code && /(?:symlink|\blink)\w*\(/.test(text))
			)
				this.whole.found?.links.addAnywhere();
			if (isScript) {
				const names = code ? [named] : namesIn(text);
				const runs = names.some(each => runsWhenNamed(each));
				if (!runs && !names.some(each => makesLinks(each) && !WORDS.has(each)))
					continue;
				const verdict = await anywhere.scripts([text]);
				if (verdict.kind === 'approve') continue;
				if (runs) return verdict;
				// Text such as "won't mv files", or a script that can't be read.
				this.whole.found?.links.addIn(null);
			} else if (
				runsWhenNamed(named) &&
				// A script of its own that wraps rex gives it a server.
				!(named === 'rex' && (name === 'qenv' || this.isLocal(spelled[0]!)))
			) {
				const verdict = await anywhere.program(rest, chain + 1);
				// That read the words after it too, unless they are its text.
				if (verdict.kind === 'hold' || !TAKES_TEXT.has(named)) return verdict;
			} else if (
				makesLinks(named) &&
				!WORDS.has(named) &&
				index < words.length - 1
			) {
				await this.whole.found?.links.add(rest, null);
			}
		}

		return approve;
	}

	private async tmux(
		name: string,
		words: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		// qenv NAME runs what follows it.
		const from = name === 'qenv' ? 3 : name === 'qtmux' ? 2 : 1;
		const args = words.slice(from);
		const spelled = args.map(word => word.spelled);
		if (spelled.some(word => KEEPS_COMMAND.test(word)))
			return hold('a tmux hook, which runs a command later');
		// What each word can be: c=send-keys on one branch, c=ls on another.
		const candidates = args.map(word => word.values ?? [word.spelled]);
		const at = candidates.findIndex(values =>
			values.some(value => KILL.test(value) || TYPES_INTO.test(value)),
		);
		// status-right '#(cmd)' runs cmd.
		if (
			candidates
				.flat()
				.some(value => TMUX_RUNS.test(value) || value.includes('#('))
		)
			return hold('a tmux command that runs a shell command');
		const {sockets, command, options} = tmuxOptions(args);
		const commands = [
			command,
			// tmux ls $s $c: $s may be the ; before $c.
			...args.filter(
				({source, values, several}, index) =>
					(index > 0 && mayEndCommand(args[index - 1]!)) ||
					(!values && several && source.includes(';')),
			),
		];
		const unread =
			name === 'tmux' && commands.some(word => word && !word.values);
		if (at === -1 && !unread) return approve;
		const acts = at === -1 ? "a tmux command that can't be read" : spelled[at]!;
		// A name such as x/.. would put the socket directory at /tmp itself.
		if (name !== 'tmux' && !/^\w[\w-]*$/.test(words[1]?.spelled ?? ''))
			return hold(`${acts} with a name that isn't plain`);
		if (candidates[at]?.some(value => KILL.test(value))) {
			const runner = programName(this.invocation.words[0]!.spelled);
			if (runner !== 'env' && !TMUX.has(runner))
				return hold(`${acts} through ${this.invocation.words[0]!.source}`);
			// tmux takes the last socket it is given, not qtmux's own.
			if (name === 'qtmux' && spelled.some(word => /^-[SL]/.test(word)))
				return hold(`${acts} on another socket than qtmux's`);
			if (name === 'qenv' && words[2]?.spelled !== 'tmux')
				return hold(`${acts} given to ${words[2]?.spelled}, which may run it`);
		} else if (
			name !== 'tmux' &&
			sockets.length === 0 &&
			spelled.slice(0, Math.max(at, 0)).some(word => /^-\w*L/.test(word))
		)
			// Which directory the label is looked up in isn't shown.
			return hold(`${acts} on a socket named only by its label`);

		if (
			name === 'qenv' &&
			words[2]?.spelled !== 'tmux' &&
			/\bREX_SERVER\b|--server\b/.test(
				unquoted(this.whole.command).replaceAll(QA_REX_SERVER, ''),
			)
		)
			return hold(`${acts} on a Rex server that may not be qenv's`);

		// $A or {-S,/x} before the command can name another socket.
		if (
			args.slice(0, Math.max(at, 0)).some(word => word.several) ||
			options.some(({values}) => values?.length !== 1)
		)
			return hold(`${acts} on a socket that can't be read`);
		const isolated =
			sockets.length === 0
				? name !== 'tmux'
				: await this.isolated(sockets.at(-1)!);
		return isolated ? approve : hold(`${acts} outside an isolated socket`);
	}

	/** Typing into a Rex server or ending what runs there, as for tmux. */
	private async rex(words: readonly ExpandedWord[]): Promise<ApprovalVerdict> {
		const end = words.findIndex(({spelled}) => spelled === '--');
		const args = end === -1 ? words : words.slice(0, end);
		const spelled = args.map(word => word.spelled);
		if (spelled.some(word => /^(?:-h|--help)$/.test(word))) return approve;
		const operands = args.filter(
			(word, index) =>
				!word.spelled.startsWith('-') &&
				!REX_TAKES_VALUE.test(spelled[index - 1] ?? ''),
		);
		const [verb, noun] = operands;
		const verbs = (verb?.values ?? []).flatMap(value =>
			(REX_GROUPS.has(value) && noun ? (noun.values ?? [null]) : ['']).map(
				each => each !== null && `${value} ${each}`.trim(),
			),
		);
		const acts = verbs.find(each => each && REX_ACTS.test(each));
		if (!acts && (!verb || verb.values) && !verbs.includes(false))
			return approve;
		return (await this.hasOwnRex(args))
			? approve
			: hold(
					`${acts ? `rex ${acts}` : "a rex command that can't be read"} outside an isolated server`,
				);
	}

	/**
	 * Whether rex runs on a server in a temporary directory: the one named, or
	 * the one of the home or runtime directory it is given. Else whether the
	 * script moves it there, or sources a file, which may.
	 */
	private async hasOwnRex(args: readonly ExpandedWord[]): Promise<boolean> {
		const {assigns, words} = this.invocation;
		const given = (name: RegExp) => [
			...assigns
				.filter(assign => name.test(`${assign.name}=`))
				.map(({value}) => value.values),
			...valuesAfter(words, name).map(({values}) => values),
		];
		const named = [
			...given(/^REX_SERVER=/),
			...valuesAfter(args, /^(?:-\w*S|--server(?:=|$))/).map(
				({values}) => values,
			),
		];
		const places =
			named.length > 0 ? named.slice(-1) : given(/^(?:XDG_RUNTIME_DIR|HOME)=/);
		if (places.length === 0 || (named.length === 0 && places.includes(null)))
			return MOVES_REX.test(this.whole.command);
		for (const place of places.flat())
			if (place === null || !(await this.isTemporary(rexSocket(place))))
				return false;
		return true;
	}

	private async isTemporary(target: string): Promise<boolean> {
		const {roots, reserved} = this.policy;
		return (
			!mayClimb(target) &&
			roots.some(root => target.startsWith(root)) &&
			!reserved.some(root => target.startsWith(root)) &&
			(await this.whole.links.reach(target, true)) === null
		);
	}

	/** Whether every value of a socket is under a /tmp/q-* directory. */
	private async isolated(sockets: Values): Promise<boolean> {
		if (!sockets) return false;
		for (const socket of sockets) {
			// What a glob finds may be a link to the user's own.
			if (/[*?[{]/.test(socket)) return false;
			if (!(await isIsolatedSocket(socket, this.policy))) return false;
			if (await this.whole.links.reach(socket, true)) return false;
		}

		return true;
	}

	private async deletes(
		what: string,
		args: readonly ExpandedWord[],
	): Promise<ApprovalVerdict> {
		const end = args.findIndex(({spelled}) => spelled === '--');
		const targets = args.filter(({spelled}, index) =>
			end === -1 || index < end ? !spelled.startsWith('-') : index > end,
		);
		// rm -rf $D deletes nothing when D is empty.
		if (targets.length === 0)
			return this.invocation.dropped.length > 0
				? approve
				: hold(`${what} with no target`);
		for (const target of targets) {
			const verdict = await this.target(what, target);
			if (verdict.kind === 'hold') return verdict;
		}

		return approve;
	}

	/** Whether everything a word can name may be deleted. */
	private async target(
		what: string,
		{source, values}: ExpandedWord,
	): Promise<ApprovalVerdict> {
		const paths = values && this.absolute(values.filter(value => value !== ''));
		if (!paths)
			return hold(
				`${what} of ${source}, which can't be placed inside the space`,
			);
		for (const target of paths) {
			if (mayClimb(target)) return hold(`${what} of ${source} may climb out`);
			if (globsThroughLinks(target))
				return hold(
					`${what} of ${source}, a glob that can pass through a link`,
				);
			// rm deletes a link itself, but shred writes over what it leads to.
			const followLast = entersLink(target) || what === 'shred';
			const place = await placeOf(target, this.policy, {followLast});
			if (place.kind === 'hold') return hold(`${what}: ${place.reason}`);
			const link = await this.whole.links.reach(target, followLast);
			if (link)
				return hold(
					`${what} of ${source} through ${link}, which the command may make a link`,
				);
		}

		return approve;
	}

	/** `paths` from every directory the shell may be in, as written. */
	private absolute(paths: readonly string[]): string[] | null {
		const from = this.cwd;
		if (!from && paths.some(target => !target.startsWith('/'))) return null;
		return paths.flatMap(target =>
			target.startsWith('/')
				? [target]
				: (from ?? []).map(directory => `${directory}/${target}`),
		);
	}

	private async finds(
		args: readonly ExpandedWord[],
		chain: number,
	): Promise<ApprovalVerdict> {
		const spelled = args.map(word => word.spelled);
		// find's own options come before the start paths.
		let from = 0;
		while (/^-(?:[PLH]|O\d|D|-)$/.test(spelled[from] ?? ''))
			from += spelled[from] === '-D' ? 2 : 1;
		const first = spelled.findIndex(
			(word, index) => index >= from && /^[-(!]/.test(word),
		);
		const given = args.slice(from, first === -1 ? undefined : first);
		const starts = given.length > 0 ? given : [HERE];
		// {} is anything under a start, which may be the whole worktree.
		const deletes: string[] = [];
		// -name '*.pyc', but not ! -path './.git/*' or -path ./.git -prune.
		const patterns = args.filter(
			(word, index) =>
				namesAgentConfig(word.spelled) &&
				index >= from + given.length &&
				!/^(?:!|-not)$/.test(spelled[index - 2] ?? '') &&
				spelled[index + 1] !== '-prune',
		);
		for (const {command, inPlace} of findCommands(args)) {
			// A script, such as sh -c's, is read as one below.
			const names = command.map(({spelled}) =>
				/\s/.test(spelled.trim()) ? '' : programName(spelled),
			);
			// It runs on what is there, or in the directory with -execdir.
			const state = args.find(word => this.mayBeState(word));
			if (state && !onlyReads(names[0] ?? '', command.slice(1)))
				return hold(`${names[0]} may be given ${state.source}, ${STATE}`);
			// Behind any wrapper: -exec nice rm {} +.
			const at = takesText(names[0] ?? '', names)
				? -1
				: names.findIndex(name => DELETES.has(name));
			if (at === -1) {
				const from: Check = inPlace ? this : this.anywhere;
				// {} may be a link, or in any directory under a start.
				const links = names.findIndex(name => makesLinks(name));
				if (links !== -1)
					await this.whole.found?.links.add(
						command
							.slice(links)
							.map(word =>
								word.spelled.includes('{}') ? {...word, values: null} : word,
							),
						from.runsIn,
					);
				for (const found of [
					...starts.map(start => ({at: from, word: start})),
					...patterns.map(pattern => ({at: this.anywhere, word: pattern})),
				]) {
					const verdict = await found.at.program(
						withInput(command, '{}', found.word),
						chain + 1,
					);
					if (verdict.kind === 'hold') return verdict;
				}

				continue;
			}

			deletes.push(names[at]!);
			const others = command
				.slice(at + 1)
				.filter(({spelled}) => spelled !== '{}' && !spelled.startsWith('-'));
			if (others.length === 0) continue;
			const verdict = await this.anywhere.deletes(names[at]!, others);
			if (verdict.kind === 'hold') return verdict;
		}

		// {-delete,-print} is written in one word.
		const isDelete = args.some(
			({source, spelled}) =>
				spelled === '-delete' || /\{[^}]*-delete/.test(source),
		);
		if (!isDelete && deletes.length === 0) return approve;
		if (spelled.some(word => /^-(?:L|H|follow|files0-from)$/.test(word)))
			return hold(
				'a find that deletes and follows links or reads its paths from a file',
			);
		if (patterns[0])
			return hold(
				`a find that deletes ${patterns[0].source}, agent configuration`,
			);
		// $(x) may be -follow, or an -o with an action of its own.
		const unread = args.find(
			({values, source}, index) =>
				index >= from + given.length &&
				!values &&
				/[$`]/.test(source) &&
				!/^-(?:[ac]?newer|[ac](?:min|time)|group|i?(?:lname|name|path|regex|wholename)|m(?:in|ax)depth|m(?:min|time)|perm|size|type|user)$/.test(
					spelled[index - 1] ?? '',
				),
		);
		if (unread)
			return hold(
				`a find that deletes with ${unread.source}, which can't be read`,
			);
		for (const start of starts) {
			if (isDelete) {
				const verdict = await this.target('find -delete', start);
				if (verdict.kind === 'hold') return verdict;
			}

			const paths = start.values && this.absolute(start.values);
			if (deletes.length > 0 && !(paths && (await this.allInside(paths))))
				return hold(
					`find -exec ${deletes[0]} under ${start.source}, which can't be placed inside the space`,
				);
		}

		return approve;
	}

	private async allInside(paths: readonly string[]): Promise<boolean> {
		for (const target of paths) {
			if (
				path.posix.normalize(target).replace(/\/$/, '') !==
					this.policy.worktree &&
				!(await approvedPlace(target, this.policy))
			)
				return false;
			if (await this.whole.links.reach(target, entersLink(target)))
				return false;
		}

		return true;
	}

	/** Holds when one of `words` is agent configuration in the checkout. */
	private async writes(
		words: readonly ExpandedWord[],
		what: string,
	): Promise<ApprovalVerdict> {
		const checkout = this.policy.worktree ?? this.policy.mainRoot;
		const roots = [checkout, await resolveReal(checkout, this.policy)];
		for (const {spelled, values, source} of words) {
			const held = hold(`${what} writes ${source}, agent configuration`);
			// These are held in any directory, the main checkout's too.
			if (
				/^(?:a redirect|tee)$/.test(what) &&
				[source, spelled, ...(values ?? [])].some(each =>
					namesConfigAnywhere(bare(each)),
				)
			)
				return held;
			if (!values) {
				// What follows the last expansion is the path inside what it names.
				if (
					namesAgentConfig(spelled.replace(/^.*[$)}][^/]*\/+/, '')) ||
					(spelled.startsWith('~/') && USER_CONFIG.test(spelled.slice(1)))
				)
					return held;
				continue;
			}

			for (const value of values) {
				if (value === '') continue;
				const targets = this.absolute([value]);
				if (!targets && namesAgentConfig(value)) return held;
				for (const target of targets ?? []) {
					if (this.isUserConfig(target)) return held;
					if (await this.isAgentConfig(target, roots)) return held;
				}
				const placed = this.runsIn?.map(from =>
					value.startsWith('/') ? value : `${from}/${value}`,
				);
				for (const target of placed ?? [value])
					if (await this.linkedToAgentConfig(target, roots, what)) return held;
			}
		}

		return approve;
	}

	/** Where the links a program makes are placed from. */
	private get runsIn(): Values {
		return this.cwd ?? this.whole.start;
	}

	/** Whether a link the command makes can lead a write to agent config. */
	private async linkedToAgentConfig(
		target: string,
		roots: readonly string[],
		what: string,
	): Promise<boolean> {
		// A link to a link adds where that one leads.
		const paths = new Set([target]);
		for (const each of paths) {
			if (paths.size > MAX_LINKS) return true;
			for (const link of await this.whole.links.passed(each, true)) {
				const {at, rest, to} = link;
				if (to === null) {
					// As for a write to $X/rest.
					if (rest && namesAgentConfig(rest)) return true;
					continue;
				}

				const led = to.startsWith('/')
					? path.posix.join(to, rest)
					: path.posix.join(path.posix.dirname(at), to, rest);
				if (
					led.startsWith('/')
						? (what !== 'ln' &&
								namesConfigAnywhere(led) &&
								!this.policy.roots.some(root => led.startsWith(root))) ||
							(await this.isAgentConfig(led, roots))
						: namesAgentConfig(led.replace(/^(?:\.\.\/)+/, ''))
				)
					return true;
				paths.add(led);
			}
		}

		return false;
	}

	/** Whether it is a config file in the user's home, not a script that ends so. */
	private isUserConfig(target: string): boolean {
		return (
			USER_CONFIG.test(target) &&
			!this.policy.roots.some(root => target.startsWith(root))
		);
	}

	private async isAgentConfig(
		target: string,
		roots: readonly string[],
	): Promise<boolean> {
		const absolute = path.posix.normalize(target);
		// Through a link such as c -> .claude, the real path is written.
		return [absolute, await resolveReal(absolute, this.policy)].some(where => {
			const relative = roots
				.map(root => below(where, root))
				.find(inside => inside !== null);
			return (
				Boolean(relative) && mayBeAgentConfig(relative!.replace(/\/+$/, ''))
			);
		});
	}
}

const STATE = "Pappardelle's own state";
const MAYBE_STATE = `which may be ${STATE}`;
/** Programs that write the files they are given, and no others. */
const WRITES_ONLY = new Set([
	'chmod',
	'cp',
	'mkdir',
	'mv',
	'rm',
	'rmdir',
	'tee',
	'touch',
]);

/** env's option that splits a word into a command: -S, --split-string. */
const ENV_SPLITS = /^(?:-[a-z0]*S|--s(?:p|$|=))/i;

/** Variables whose value another program runs as a command. */
const RUN_BY_OTHERS =
	/^(?:BROWSER|EDITOR|LESSOPEN|LESSCLOSE|MANPAGER|PAGER|VISUAL|SSH_ASKPASS|SUDO_ASKPASS|GIT_(?:ASKPASS|EDITOR|EXTERNAL_DIFF|PAGER|PROXY_COMMAND|SEQUENCE_EDITOR|SSH|SSH_COMMAND))$/;

/** Whether any text has a redirect or a tee into agent configuration. */
const redirectsToConfig = (text: string): boolean =>
	redirectsTo(text, namesConfigAnywhere);
const redirectsToState = (text: string): boolean => redirectsTo(text, isState);

const redirectsTo = (
	text: string,
	test: (target: string) => boolean,
): boolean =>
	[...text.matchAll(/(?:>[>|]?|\btee\b(?:\s+-a)?)\s*(\S+)/g)].some(match =>
		// > $(pwd)/.codex/x; ls, and `echo x > .mcp.json`
		match[1]!.split(/[;&|()<>,`]+/).some(each => test(each)),
	);

/** The tmux command in a word that ends a session, a pane or a server. */
const killIn = ({
	source,
	spelled,
	values,
	fromCommand,
}: ExpandedWord): string | undefined =>
	// X=(tmux kill-server), $'…' and ${X:-…} are only read as written. What a
	// $(…) runs is a command of its own.
	[spelled, ...(values ?? []), fromCommand ? '' : unescaped(source)]
		.map(value => KILL.exec(value)?.[0])
		.find(Boolean);

/** Settings whose value git runs as a command. */
const GIT_RUNS =
	/^(?:core\.(?:pager|sshcommand|askpass|fsmonitor)|pager\..+|diff\.external|.+\.(?:cmd|textconv|clean|smudge|process|driver|helper))$/i;
/** The subcommands that have rules of their own. */
const GIT_CHECKED = /^(?:push|stash|worktree|config|rebase|bisect|submodule)$/;

/** The commands git runs from a setting, an alias or rebase's --exec. */
function gitScripts(
	spelled: readonly string[],
	subcommand: readonly string[],
): string[] {
	const [sub = '', ...args] = subcommand;
	const before = spelled.slice(0, spelled.length - subcommand.length);
	const settings =
		sub === 'config'
			? args.map((word, index) => `${args[index - 1] ?? ''}=${word}`)
			: before;
	const kept = settings.flatMap(setting => {
		const [, name, value] = /^([^=]*)=(.*)$/s.exec(setting) ?? [];
		if (!name || !value) return [];
		if (value.startsWith('!')) return [value.slice(1)];
		if (/editor$/i.test(name)) return [edits(value)];
		return GIT_RUNS.test(name) ? [value] : [];
	});
	const attached =
		sub === 'rebase'
			? args.flatMap(
					word => /^(?:--exec=|-[a-z]*x)(.+)$/s.exec(word)?.[1] ?? [],
				)
			: [];
	return [...kept, ...attached];
}

/** An editor as git runs it, on a file that holds text the agent wrote. */
const edits = (editor: string): string => `${editor} /dev/stdin`;

/** The path of a rex server given as unix:///x. */
const rexSocket = (server: string): string => server.replace(/^unix:\/\//, '');

/** The word xargs or parallel puts its input in place of. */
function placeholder(wrappers: readonly string[]): string {
	for (const [index, word] of wrappers.entries()) {
		const given = /^(?:-[0rtpx]*[Ii]|--replace=?)(.*)$/.exec(word)?.[1];
		if (given) return given;
		if (/^-[0rtpx]*I$/.test(word)) return wrappers[index + 1] ?? '{}';
	}

	return '{}';
}

/** `words` with `mark` standing for what a program reads or finds. */
const withInput = (
	words: readonly ExpandedWord[],
	mark: string,
	input = FROM_INPUT,
): ExpandedWord[] =>
	words.map(word => {
		if (word.spelled === mark)
			return {...input, several: input.several || word.several};
		if (!word.spelled.includes(mark)) return word;
		const spelled = word.spelled.replaceAll(mark, FROM_INPUT.spelled);
		return {...word, spelled, values: null, several: true};
	});

/** What each -exec and -ok runs, and whether where find does: not -execdir. */
function findCommands(
	args: readonly ExpandedWord[],
): Array<{command: ExpandedWord[]; inPlace: boolean}> {
	return args.flatMap((word, index) => {
		if (!/^-(?:exec|ok)(?:dir)?$/.test(word.spelled)) return [];
		const rest = args.slice(index + 1);
		// A + ends it only after {}, which is then many files.
		const isMany = (at: number) =>
			rest[at]!.spelled === '+' && rest[at - 1]?.spelled === '{}';
		const end = rest.findIndex(
			({spelled}, at) => spelled === ';' || isMany(at),
		);
		const command = end === -1 ? rest : rest.slice(0, end);
		return [
			{
				command:
					end !== -1 && isMany(end)
						? [...command.slice(0, -1), {...command.at(-1)!, several: true}]
						: command,
				inPlace: !word.spelled.endsWith('dir'),
			},
		];
	});
}

/** Where a file copied into a directory lands. */
function landing(file: ExpandedWord, directory: ExpandedWord): ExpandedWord {
	const into = (left: string, right: string) =>
		`${left}/${path.posix.basename(right)}`;
	return {
		...file,
		spelled: into(directory.spelled, file.spelled),
		values:
			directory.values &&
			file.values &&
			directory.values.flatMap(left =>
				file.values!.map(right => into(left, right)),
			),
	};
}

/** The words that can name a file a program writes. */
function filesWritten(
	name: string,
	args: readonly ExpandedWord[],
): readonly ExpandedWord[] {
	if (DELETES.has(name)) return [];
	if (name === 'find')
		return args.filter((_, index) =>
			/^-f(?:print0?|printf|ls)$/.test(args[index - 1]?.spelled ?? ''),
		);
	const operands = args.filter(({spelled}) => !spelled.startsWith('-'));
	if (WRITES_OPTION.has(name)) {
		const outputs = args.flatMap(({spelled}, index) =>
			/^(?:-[ODo]|--(?:output|dir|directory))$/.test(spelled)
				? args.slice(index + 1, index + 2)
				: /^--(?:output|dir|directory)=/.test(spelled)
					? optionValues(args[index]!)
					: [],
		);
		if (name !== 'git') return outputs;
		const at = operands.findIndex(({spelled}) =>
			/^(?:mv|checkout|restore)$/.test(spelled),
		);
		if (at === -1) return outputs;
		const files = operands.slice(at + 1);
		return operands[at]!.spelled === 'mv'
			? [...outputs, ...filesWritten('mv', files)]
			: [...outputs, ...files];
	}

	const options = args.flatMap(word => optionValues(word));
	const inPlace = args.some(({spelled}) => WRITES_IN_PLACE.test(spelled));
	if (READERS.has(name) && !inPlace) {
		const named = args.findIndex(({spelled}) =>
			/^(?:-o|--output)$/.test(spelled),
		);
		return [
			// sed 'w file' and awk '{print > "file"}'
			...args
				.filter(({spelled}) => /\s/.test(spelled))
				.flatMap(word => scriptWords(word)),
			...(named === -1 ? [] : args.slice(named + 1, named + 2)),
			...(name === 'sort' ? options : []),
		];
	}

	if (TAKES_TEXT.has(name) && name !== 'yq') return [];
	if (WRITES_LAST.has(name) || MOVES_FILES.has(name)) {
		// cp -rt dir file, but rsync's t keeps times.
		const into =
			name !== 'rsync' && name !== 'scp'
				? args.findIndex(({spelled}) =>
						/^(?:-[A-Za-z]*t|--t[\w-]*)$/.test(spelled),
					)
				: -1;
		const named = args.find(({spelled}) => /^--t[\w-]*=/.test(spelled));
		const [target] = named
			? optionValues(named)
			: into === -1
				? operands.slice(-1)
				: args.slice(into + 1, into + 2);
		return target
			? [
					target,
					...(MOVES_FILES.has(name) ? operands : []),
					...options,
					...operands
						.filter(operand => operand !== target)
						.map(operand => landing(operand, target)),
				]
			: options;
	}

	if (name === 'tar') {
		// It writes names of its own where it runs.
		return extracts(args) ? [...operands, ...options, HERE] : options;
	}

	return [
		...operands,
		...options,
		...(name === 'patch' ? [HERE] : []),
		...(EDITORS.has(name) ? args.flatMap(word => scriptWords(word)) : []),
	];
}

// env -C dir and the like run the command somewhere else, and systemd-run
// starts it outside the shell's directory.
const MOVES_FIRST =
	/^(?:-\w*C|--(?:chdir|cwd|dir|wd|working-directory)|(?:.*\/)?systemd-run$)/;

/** isAgentConfig for a path whose first part may be a glob, such as .c*. */
function mayBeAgentConfig(relative: string): boolean {
	const [first = '', ...rest] = relative.split('/');
	// A glob matches a leading dot only by naming it.
	if (!/^\..*[*?[]/.test(first)) return isAgentConfig(relative);
	const glob = new Bun.Glob(first);
	return CONFIG_NAMES.some(
		name => glob.match(name) && isAgentConfig([name, ...rest].join('/')),
	);
}

/** Link makers that are more often only a word: npm version patch. */
const WORDS = new Set(['link', 'patch', 'rename']);

/** The files in a home directory that decide what an agent may do. */
const USER_CONFIG =
	/^[^\n;]*\/(?:\.claude\/settings[^/]*\.json|\.codex\/[^/]*\.(?:json|toml)|\.mcp\.json)$/i;

/** The same for a path from a directory that isn't known. */
const namesAgentConfig = (relative: string): boolean =>
	mayBeAgentConfig(relative) || /^settings[\w.*-]*\.json$/.test(relative);

/** What each word of a script may name as a program. */
const namesIn = (script: string): string[] =>
	script.split(/[\s;&|()`]+/).map(each => programName(each));

/** Whether a program is worth checking wherever an argument names it. */
const runsWhenNamed = (name: string) =>
	DELETES.has(name) ||
	TMUX.has(name) ||
	SHELL.test(name) ||
	[
		'find',
		'gh',
		'git',
		'pappardelle',
		'qkill',
		'rex',
		'rsync',
		'scp',
		'ssh',
		'tee',
	].includes(name) ||
	namesHardStop(name);

function takesText(name: string, spelled: readonly string[]): boolean {
	// mise install helm, npm rm x and docker rm x name no program.
	if (name === 'mise') return !/^(?:x|exec|run|r)$/.test(spelled[1] ?? '');
	if (/^(?:npm|pnpm|yarn|bun|docker|podman)$/.test(name))
		return spelled[1] === 'rm';
	// find() checked what it runs.
	if (name === 'find') return true;
	if (!TAKES_TEXT.has(name)) return false;
	// pappardelle companion run, git bisect run, git submodule foreach and git
	// rebase -x run a command.
	return !(
		['git', 'pappardelle'].includes(name) &&
		spelled.some(word =>
			/^(?:run|foreach|-[a-z]*x|--exec.*|filter-branch)$/.test(word),
		)
	);
}

const mayEndCommand = ({values}: ExpandedWord): boolean =>
	!values || values.some(value => value.endsWith(';'));

const STDIN = /^(?:-|\/dev\/(?:stdin|fd\/.*)|\/proc\/.*)$/;
/** The options that take a value, by interpreter. */
const TAKES_VALUE: ReadonlyArray<readonly [program: RegExp, option: RegExp]> = [
	[/sh$/, /^[-+]\w*[oO]$/],
	[/^python/, /^-[WX]$/],
	[/^(?:perl|ruby)$/, /^-I$/],
	[
		/^(?:node|bun|deno)$/,
		/^(?:-r|--(?:input-type|import|require|preload|loader|env-file))$/,
	],
];

/** Whether an interpreter's program is its input or another command's. */
function runsItsInput(
	name: string,
	args: readonly ExpandedWord[],
	fed: boolean,
): boolean {
	if (EDITORS.has(name)) return fed;
	if (!RUNS_INPUT.test(name)) return false;
	const shell = SHELL.test(name);
	const takesValue = TAKES_VALUE.find(([program]) => program.test(name))?.[1];
	const spelled = args.map(word => word.spelled);
	if (shell && shellScriptAt([name, ...spelled]) !== null) return false;
	const at = spelled.findIndex(
		(word, index) =>
			!/^[-+]./.test(word) && !takesValue?.test(spelled[index - 1] ?? ''),
	);
	const script = spelled[at];
	// bash $OPTS may be bash -s, which runs its input.
	const options = at === -1 ? spelled : spelled.slice(0, at);
	if (
		fed &&
		(shell || !options.some(word => CODE_OPTION.test(word))) &&
		args.slice(0, at + 1).some(word => mayBeOption(word))
	)
		return true;
	if (script?.startsWith('<(')) return true;
	// /dev/std?n and /dev//stdin are the input too.
	if (script && (STDIN.test(script) || /^\/+(?:\.\/+)*dev\//.test(script)))
		return true;
	return (
		fed && (at === -1 || (shell && options.some(word => /^-\w*s/.test(word))))
	);
}

/** Whether env -S splits a word this can't read, or joins the words after it. */
function splitsMore(
	wrappers: readonly ExpandedWord[],
	followed: boolean,
): boolean {
	const at = wrappers.findIndex(({spelled}) => programName(spelled) === 'env');
	const split =
		at !== -1 &&
		wrappers.slice(at + 1).find(({spelled}) => ENV_SPLITS.test(spelled));
	if (!split) return false;
	return envScript(split) === null
		? !/^(?:-S|--split-string)$/.test(split.spelled)
		: followed;
}

/** Variables whose value the shell runs, or the file it names. */
const RUNS_VALUE = /^(?:PROMPT_COMMAND|BASH_ENV)$/;
/** Variables the shell expands each time it uses them. */
const EXPANDS_VALUE = /^(?:PS[04]|ENV)$/;

const runsItsValue = (name: string, {values}: ExpandedWord): boolean =>
	(RUNS_VALUE.test(name) && !values?.every(value => value === '')) ||
	(EXPANDS_VALUE.test(name) && !values?.every(value => !/[$`/]/.test(value)));

/** `word` from its character `start` on. */
const past = (word: ExpandedWord, start: number): ExpandedWord => ({
	...word,
	source: word.source.slice(start),
	spelled: word.spelled.slice(start),
	values: word.values?.map(value => value.slice(start)) ?? null,
});

/** The files a program is given come before its options, for a clearer reason. */
const optionsLast = (args: readonly ExpandedWord[]): ExpandedWord[] => [
	...args.filter(({spelled}) => !/^-\w+$/.test(spelled)),
	...args.filter(({spelled}) => /^-\w+$/.test(spelled)),
];

/** The tmux kill in a search or a message, which that program doesn't run. */
function quotedKill(words: readonly ExpandedWord[]): string | undefined {
	const [first, ...args] = programIn(words);
	return first && onlyQuotes(first.spelled, args)
		? args.map(word => killIn(word)).find(Boolean)
		: undefined;
}

/**
 * Whether a command puts text in a file, where another may run it, or is fed
 * text and may be what runs it.
 */
function keepsOutput({words, redirects, fed, reads}: Invocation): boolean {
	const [first, ...args] = programIn(words);
	return (
		((fed || reads) &&
			first !== undefined &&
			!onlyReads(first.spelled, args) &&
			!onlyQuotes(first.spelled, args)) ||
		redirects.some(
			({op, target}) =>
				op.includes('>') &&
				!/^(?:\d+|-|\/dev\/(?:null|stdout|stderr))$/.test(target.spelled),
		)
	);
}

/** What a word may be: $'…' and ${X:-…} are only known as written. */
const mayRead = ({
	source,
	spelled,
	values,
	fromCommand,
}: ExpandedWord): readonly string[] =>
	values ??
	(/\$'|\$\{\w+:?[-=+]/.test(source) && !fromCommand
		? [
				unescaped(source)
					.replaceAll(/\$\{\w+:?[-=+]([^}]*)\}/g, '$1')
					.replaceAll(/^"|"$/g, ''),
			]
		: [spelled]);

/** Whether a program that may run it is given another command's output. */
function takesOutput({words, assigns}: Invocation): boolean {
	const [first, ...args] = programIn(words);
	return (
		first !== undefined &&
		!onlyReads(first.spelled, args) &&
		!onlyQuotes(first.spelled, args) &&
		[...words, ...assigns.map(({value}) => value)].some(
			({fromCommand, values}) => fromCommand || !values,
		)
	);
}

/** A Rex server under a /tmp/q-* directory, written out in full. */
const QA_REX_SERVER =
	/(?:\bREX_SERVER=|--server[= ])(?:unix:\/\/)?\/tmp\/q-(?!\S*\.\.)[\w./-]+(?=[\s'"]|$)/g;

/** Editors and pagers that run nothing of what they are given. */
const PLAIN_EDITOR = /^(?:true|:|cat|less|more)?$/;

/** Whether a command runs a file, its input or, as an editor, a message. */
function runsFile({words, redirects, assigns}: Invocation): boolean {
	const [first, ...args] = programIn(words);
	const spelled = first?.spelled ?? '';
	const name = programName(spelled);
	const editor = [
		...assigns.map(({name, value}) => `${name}=${value.spelled}`),
		...words.map(word => word.spelled),
	].some(word => {
		const [, set = '', value = ''] = /^(\w+)=(.*)$/s.exec(word) ?? [];
		return RUN_BY_OTHERS.test(set) && !PLAIN_EDITOR.test(value);
	});
	return (
		editor ||
		(name === 'exec' && redirects.some(({op}) => op.startsWith('<'))) ||
		/^(?:source|\.)$/.test(spelled) ||
		(/^\.{0,2}\//.test(spelled) && !/^\/(?:usr\/)?bin\//.test(spelled)) ||
		(SHELL.test(name) &&
			shellScriptAt([name, ...args.map(word => word.spelled)]) === null)
	);
}

const SETS_PATH = /(?:^|[\s;&|(])(?:PATH|path)\+?=/;

/** Whether a word that isn't known may be an option, or name the input. */
const mayBeOption = ({spelled, values, several}: ExpandedWord): boolean =>
	// "$DIR/x.sh" is a file.
	(!values && (several || !/\/[\w-]+\.\w+$/.test(spelled))) ||
	(values !== null &&
		values.length > 1 &&
		values.some(value => /^(?:[-+]|$)/.test(value) || STDIN.test(value)));

/** The words of a script in an argument, such as sed's or vim's. */
const scriptWords = (word: ExpandedWord): ExpandedWord[] =>
	word.spelled
		// vim's w!file is a write too.
		.split(/[\s"'{}();|]+|\bw(?:rite)?!/)
		// .* is a pattern there, not a glob.
		.filter(spelled => !/[*?[]/.test(spelled))
		.map(spelled => ({...word, spelled, values: [spelled]}));

/** The command in env -S'cmd' or --split-string=cmd. */
const envScript = ({spelled}: ExpandedWord) =>
	/^(?:-S|--split-string=)(.+)$/s.exec(spelled)?.[1] ?? null;

/** What an option may hold in its own word: --output=x, of=x, -Cx, -sSLox. */
function optionValues(word: ExpandedWord): ExpandedWord[] {
	const {spelled, values} = word;
	if (/^--(?:exclude|ignore|filter|include)/.test(spelled)) return [];
	const named = /^-{0,2}[\w-]+=/.exec(spelled)?.[0].length;
	const letters = /^-([A-Za-z]+)/.exec(spelled)?.[1]!.length ?? 0;
	const starts = named
		? [named]
		: Array.from({length: letters}, (_, index) => index + 2);
	return starts.map(start => ({
		...word,
		spelled: spelled.slice(start),
		values: values?.map(value => value.slice(start)) ?? null,
	}));
}

/**
 * tmux's own options as getopt reads them: what each -S names (-S x, -Sx,
 * -uSx), and the command after them.
 */
function tmuxOptions(args: readonly ExpandedWord[]): {
	sockets: Values[];
	/** Its options, without the values they take. */
	options: ExpandedWord[];
	command: ExpandedWord | undefined;
} {
	const sockets: Values[] = [];
	const options: ExpandedWord[] = [];
	let index = 0;
	for (; index < args.length; index++) {
		const {spelled, values} = args[index]!;
		if (spelled === '--') index++;
		const mayBeOption =
			spelled.startsWith('-') || values?.some(value => value.startsWith('-'));
		if (!mayBeOption || spelled === '--') break;
		options.push(args[index]!);
		const option = /^-[^cfLST]*([cfLST])(.*)$/s.exec(spelled);
		if (!option) continue;
		const [, letter, attached] = option;
		const length = spelled.length - attached!.length;
		const given = attached
			? (values?.map(value => value.slice(length)) ?? null)
			: (args[++index]?.values ?? null);
		if (letter === 'S') sockets.push(given);
	}

	return {sockets, options, command: args[index]};
}
