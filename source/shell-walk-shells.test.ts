// Runs small generated scripts in the real bash and zsh, and checks that the
// walk allows every value and directory they reach. The scripts only assign
// variables, change directory, branch, loop, call functions and echo, with no
// program on their PATH.

import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test, expect} from 'bun:test';
import {invocationsOf, type ExpandedWord} from './shell-walk.ts';

const SCRIPTS = 600;
const SHELLS = [
	['/bin/bash', '--noprofile', '--norc', '-c'],
	[existsSync('/bin/zsh') ? '/bin/zsh' : '/usr/bin/zsh', '-f', '-c'],
].filter(([shell]) => existsSync(shell!));

/** Numbers from 0 to 1 that are the same for the same seed (Park-Miller). */
function randomFrom(seed: number): () => number {
	let state = seed + 1;
	const next = () => {
		state = (state * 48_271) % 2_147_483_647;
		return state / 2_147_483_647;
	};

	// Seeds next to each other start out alike.
	for (let index = 0; index < 5; index++) next();
	return next;
}

function scriptFrom(seed: number, root: string): string {
	const random = randomFrom(seed);
	const chance = (odds: number) => random() < odds;
	const pick = <Item>(items: readonly Item[]): Item =>
		items[Math.floor(random() * items.length)]!;
	const odd = chance(0.5);
	let left = 6 + Math.floor(random() * 16);
	let probes = 0;
	let loops = 0;
	let calls = 0;

	const name = () => pick(['X', 'Y', 'Z']);
	const value = () =>
		pick(
			`x|y||""|x$X|"$X"|$Y|"$Y"q|~|"$X"/b|${'${Z}'}|"${'${X}'}y"|'a*'|'a\tb'|a{x,y}|a*|'=x'`.split(
				'|',
			),
		);
	const directory = () =>
		pick(['a', 'b', 'a/b', 'b/a', 'missing', `${root}/a`, `${root}/b`, root]);
	const probe = () =>
		`echo @${probes++} ${pick([
			'"<$X>" "<$Y>" "<$Z>"',
			'$X "<$Y>"',
			'"<$X>"$Y',
			'$X$Y "<$Z>"',
			'$X{a,b}',
			'{$X,q}z',
			'$X* "<$Y>"',
		])}`;
	const plain = (): string =>
		pick([
			() => `${name()}=${value()}`,
			() => `${name()}=${value()}`,
			() => `export ${name()}=${value()}`,
			() => `cd ${directory()}`,
			() => `cd ${directory()}`,
			() => pick(['f', 'g', ':', 'true', 'false']),
			probe,
		])();
	const unusual = (): string =>
		pick([
			() => `${pick(['local', 'declare', 'readonly'])} ${name()}=${value()}`,
			() => `${name()}+=x`,
			() => `${name()}=${value()} ${pick(['f', ':', 'cd a'])}`,
			() => `$${name()} cd ${directory()}`,
			() => `$${name()} ${name()}=${value()}`,
			() => `${pick(['command', 'builtin', 'noglob'])} cd ${directory()}`,
			() => `cd ${pick(['..', '-', '"$X"', '$X', '-P a'])}`,
			() => `${pick(['pushd a', 'popd', 'set -e', 'set -u', 'shift'])}`,
			() => `read ${name()} < ${pick(['missing', '/dev/null'])}`,
			() => `printf -v ${name()} x`,
			() => `: ${'$'}{${name()}:=x}`,
			() => `(( ${name()} = 1 ))`,
			() => `unset ${name()}`,
			() => `unset -f ${pick(['f', 'cd'])}`,
			() => `time ${name()}=${value()}`,
			() => `eval '${name()}=y'`,
			() => `trap '${probe()}' ${pick(['EXIT', 'ERR', 'DEBUG', 'RETURN'])}`,
		])();
	const leave = () =>
		pick([
			...(loops > 0 ? ['break', 'continue'] : []),
			...(calls > 0 ? ['return', 'return 1'] : []),
			...(odd ? ['break 2', 'continue 2', 'return', 'exit $Y'] : []),
			'exit',
		]);
	const missing = () => (odd && chance(0.1) ? ' < missing' : '');
	const simple = () =>
		odd && chance(0.2)
			? unusual()
			: (chance(0.12) ? leave() : plain()) + missing();
	const block = (depth: number): string =>
		Array.from({length: 1 + Math.floor(random() * 3)}, () =>
			statement(depth),
		).join('; ');
	const loop = (depth: number) => {
		loops++;
		const body = block(depth);
		loops--;
		return body;
	};

	const body = (depth: number) => {
		const outer = loops;
		loops = 0;
		calls++;
		const script = block(depth);
		calls--;
		loops = outer;
		return script;
	};

	function statement(depth: number): string {
		left--;
		if (depth === 0 || left <= 0 || chance(0.35)) return simple();
		const next = () => statement(depth - 1);
		const inner = () => block(depth - 1);
		return pick([
			() => `${next()} && ${next()}`,
			() => `${next()} || ${next()}`,
			() => `${next()} | ${next()}`,
			() => `{ ${inner()}; }${missing()}`,
			() => `( ${inner()} )${missing()}`,
			() => `if ${next()}; then ${inner()}; else ${inner()}; fi`,
			() => `for ${name()} in x $Y; do ${loop(depth - 1)}; done`,
			() => `for i in 1 2; do ${loop(depth - 1)}; done${missing()}`,
			() => `while ${next()}; do ${loop(depth - 1)}; break; done`,
			() => `case $X in "$Y") ${inner()} ;; *) ${inner()} ;; esac`,
			() => `${pick(['f', 'g'])}() { ${body(depth - 1)}; }`,
		])();
	}

	const lines = ['X=x; Y=y; Z='];
	while (left > 0) lines.push(statement(3));
	return [...lines, 'echo @end "<$X>" "<$Y>" "<$Z>"'].join('\n');
}

/** Whether the shell can make `printed` of `words`, by what the walk says. */
function allows(
	[first, ...rest]: readonly ExpandedWord[],
	printed: readonly string[],
): boolean {
	if (!first) return printed.length === 0;
	if (first.several)
		return Array.from({length: printed.length + 1}, (_, count) => count).some(
			count => allows(rest, printed.slice(count)),
		);
	return (
		printed.length > 0 &&
		(first.values?.includes(printed[0]!) ?? true) &&
		allows(rest, printed.slice(1))
	);
}

async function run(
	shell: readonly string[],
	script: string,
	root: string,
): Promise<string> {
	const empty = path.join(root, 'empty');
	const child = Bun.spawn([...shell, script], {
		cwd: root,
		env: {HOME: empty, TMPDIR: empty, PATH: empty},
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'ignore',
		// A group of its own, so a loop at one end of a pipe ends with it.
		detached: true,
	});
	const end = () => {
		try {
			process.kill(-child.pid, 'SIGKILL');
		} catch {
			// It is gone.
		}
	};

	const timer = setTimeout(end, 1000);
	try {
		const decoder = new TextDecoder();
		const reader = child.stdout.getReader();
		let output = '';
		while (output.length < 50_000) {
			const {done, value} = await reader.read();
			if (done) break;
			output += decoder.decode(value, {stream: true});
		}

		return output;
	} finally {
		clearTimeout(timer);
		end();
	}
}

/** What a shell printed that the walk says it can't. */
async function mismatches(seed: number, root: string): Promise<string[]> {
	const script = scriptFrom(seed, root);
	const reading = invocationsOf(script, {cwd: [root], tempDir: null});
	if (reading.kind === 'unreadable') return [];
	const found: string[] = [];
	for (const shell of SHELLS) {
		const output = await run(
			shell,
			script.replaceAll(/echo (@\w+)/g, 'echo "|$PWD|" $1'),
			root,
		);
		for (const line of output.split('\n')) {
			const [, cwd, id, text] = /^\|([^|]*)\| (@\w+)(.*)$/.exec(line) ?? [];
			if (cwd === undefined) continue;
			const printed = text!.split(' ').filter(Boolean);
			const allowed = reading.invocations.some(each => {
				const at = each.words.findIndex(({spelled}) => spelled === id);
				return (
					at !== -1 &&
					(each.cwd?.includes(cwd) ?? true) &&
					allows(each.words.slice(at + 1), printed)
				);
			});
			if (!allowed) found.push(`${shell[0]} seed ${seed}: ${line}\n${script}`);
		}
	}

	return found;
}

test('the real shells reach only what the walk allows', async () => {
	const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'shell-walk-')));
	for (const directory of ['a/a', 'a/b/a', 'b/a/b', 'b/b', 'empty'])
		mkdirSync(path.join(root, directory), {recursive: true});
	try {
		const seeds = Array.from({length: SCRIPTS}, (_, seed) => seed).values();
		const found: string[] = [];
		await Promise.all(
			Array.from({length: 8}, async () => {
				for (const seed of seeds) found.push(...(await mismatches(seed, root)));
			}),
		);
		expect(found[0]).toBeUndefined();
	} finally {
		rmSync(root, {recursive: true});
	}
}, 60_000);
