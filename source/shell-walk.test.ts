import {test, expect} from 'bun:test';
import {invocationsOf} from './shell-walk.ts';

function read(command: string) {
	const reading = invocationsOf(command, {cwd: ['/w'], tempDir: '/tmp'});
	if (reading.kind === 'unreadable') throw new Error(reading.reason);
	return reading.invocations;
}

/** What the last word of each `rm` can be, and where it can run. */
function targets(command: string) {
	return read(command)
		.filter(
			({words, dropped}) => words[0]?.spelled === 'rm' && dropped.length === 0,
		)
		.map(({words}) => words.at(-1)!.values);
}

const places = (command: string) => read(command).at(-1)!.cwd;

test('a word is every string the paths to it allow', () => {
	expect(targets('D=/a; rm $D/x')).toStrictEqual([['/a/x']]);
	expect(targets('D=/a; if b; then D=/c; fi; rm $D')).toStrictEqual([
		['/c', '/a'],
	]);
	expect(targets('D=/a && E=$D/b && rm "$E"/{c,d}')).toStrictEqual([
		['/a/b/c', '/a/b/d'],
	]);
	expect(targets('for D in /a /b; do rm $D; done')).toStrictEqual([
		['/a', '/b'],
	]);
	expect(targets('for D in /a/*; do rm $D; done')).toStrictEqual([null]);
	expect(targets('D=/a; D=/b rm $D')).toStrictEqual([['/a', '/b']]);
	// bash splits this into two words.
	expect(targets('D="/a /b"; rm $D')).toStrictEqual([null]);
	expect(targets('D="/a /b"; rm "$D"')).toStrictEqual([['/a /b']]);
});

test('a word that may be empty is read with it and without it', () => {
	const words = (command: string) =>
		read(command)
			.filter(({words}) => words[0]?.spelled === 'git')
			.map(({words}) => words.slice(1).map(({spelled}) => spelled));
	expect(words('E=; git $E push')).toStrictEqual([['', 'push'], ['push']]);
	expect(words('git $E push')).toStrictEqual([['$E', 'push'], ['push']]);
	expect(words('E=; git "$E" push')).toStrictEqual([['', 'push']]);
	expect(words('E=a; git $E push')).toStrictEqual([['a', 'push']]);
});

test('mktemp gives a new path when it works and nothing when it fails', () => {
	const made = '/tmp/tmp.XXXXXXXXXX';
	expect(targets('D=$(mktemp -d); rm $D/x')).toStrictEqual([
		[`${made}/x`, '/x'],
	]);
	expect(targets('D=$(mktemp -d) && rm $D/x')).toStrictEqual([[`${made}/x`]]);
	expect(targets('D=$(mktemp -d) || exit; rm $D/x')).toStrictEqual([
		[`${made}/x`],
	]);
	expect(targets('if ! D=$(mktemp -d); then rm $D/x; fi')).toStrictEqual([
		['/x', `${made}/x`],
	]);
	expect(targets('D=$(mktemp -d -p /b n.XXX) && rm $D')).toStrictEqual([
		['/b/n.XXX'],
	]);
	expect(targets('TMPDIR=/b; D=$(mktemp -d) && rm $D')).toStrictEqual([
		['/b/tmp.XXXXXXXXXX'],
	]);
});

test('a loop is followed until nothing changes, or forgotten', () => {
	expect(
		targets('D=/a; while b; do rm $D; D=/c; done; rm $D').at(-1),
	).toStrictEqual(['/a', '/c']);
	expect(targets('D=/a; while b; do D=$D/c; done; rm $D')).toStrictEqual([
		null,
	]);
	expect(
		targets('D=/a; for i in 1 2; do D=/b; break; D=/c; done; rm $D'),
	).toStrictEqual([['/a', '/b', '/c']]);
});

test('a variable is every value the command gives it anywhere', () => {
	// What would skip or undo the last value, in one of the shells or in both.
	for (const command of [
		'D=/b; { D=/a; } < missing; rm "$D"',
		'D=/a; while b; do while b; do D=/b; break 2; done; D=/a; done; rm "$D"',
		'D=/a; while b; do D=/b; ls | break; D=/a; done; rm "$D"',
		'D=/b; export D=/a > /nope/x; rm "$D"',
		'D=/a; F=/b; F=$D; D=$F; rm "$D"',
	]) {
		const values = targets(command)[0];
		expect(values?.includes('/b') ?? true, command).toBe(true);
	}

	for (const command of [
		'f() { D=/b; local D=/a; }; D=/a; f; rm "$D"',
		'D=/a; readonly D; rm "$D"',
		'D=/a; read D < f; rm "$D"',
		'D=/a; D+=/b; rm "$D"',
		'D=/a; (( D = 1 )); rm "$D"',
		'D=; case x in ${D:=/b}) :;; esac; rm "$D"',
		'rm "$D"; D=/a',
	])
		expect(targets(command), command).toStrictEqual([null]);
});

test('a word that both shells read the same way is known, and no other', () => {
	// An empty word is dropped, so the next one is the program.
	expect(
		read('E=; $E rm x')
			.at(-1)!
			.words.map(({spelled}) => spelled),
	).toStrictEqual(['rm', 'x']);
	expect(targets('E=; if b; then E=x; fi; rm $E')).toStrictEqual([['x']]);
	expect(targets('D=/a; Da=/b; rm $D{a,b}')).toStrictEqual([null]);
	expect(targets("D='/a/*'; rm $D")).toStrictEqual([null]);
	expect(targets('D=\'/a/*\'; rm "$D"')).toStrictEqual([['/a/*']]);
	// bash sets D to /ax and then to /ay.
	expect(targets('export D=/a{x,y}; rm "$D"')).toStrictEqual([null]);
});

test('nothing is known after what is not followed', () => {
	for (const command of [
		'. ./x.sh',
		"eval 'D=/a'",
		'jobs -l',
		'mapfile -C f D < x',
		'command cd /b',
		'command eval D=/b',
		'nocorrect D=/b',
		'"$X" D=/b',
		'pushd /b',
		'break 2',
		'exit x y',
		'wait "$X" D',
		'setopt cdablevars',
		'export -f f',
		'printf "$X" D /b',
		'cd() { :; }; unset -f cd',
	])
		for (const after of ['rm "$D"', 'cd /a && rm "$D"']) {
			const found = read(`D=/a; ${command}; ${after}`).findLast(
				({words}) => words[0]?.spelled === 'rm',
			);
			expect(found!.words.at(-1)!.values, command).toBeNull();
			expect(found!.cwd, command).toBeNull();
		}
});

test('the guesses keep what is known after what is not followed', () => {
	for (const command of [
		'D=/a; . ./x.sh; rm "$D"',
		'D=/a; eval \'X=y\'; rm "$D"',
		'D=/a; pushd b; rm "$D"',
		'D=/a; read D; rm "$D"',
		'if x; then D=/a; fi; rm "$D"',
		'f() { D=/a; }; f; rm "$D"; cd() { :; }',
		'IFS=x; D=/a; rm "$D"',
	]) {
		const reading = invocationsOf(command, {cwd: ['/w'], tempDir: '/tmp'});
		if (reading.kind === 'unreadable') throw new Error(reading.reason);
		const guess = reading.guesses.find(
			({words}) => words[0]?.spelled === 'rm',
		)!;
		expect(guess.words[1]!.values, command).toStrictEqual(['/a']);
		expect(guess.cwd, command).toStrictEqual(['/w']);
	}
});

test('what a jump or a timed command skips is counted', () => {
	expect(
		targets(
			'D=/a; for i in 1; do while :; do break 2; exit; done; done; rm "$D"',
		),
	).toStrictEqual([null]);
	// zsh times it in a shell of its own.
	expect(targets('time D=/a; rm "$D"')).toStrictEqual([null]);
	expect(places('time cd /a; ls')).toStrictEqual(['/w', '/a']);
});

test('a command with a redirect may not have run', () => {
	expect(places('cd /a < missing; ls')).toStrictEqual(['/a', '/w']);
	expect(places('{ cd /a || exit; } < missing; ls')).toStrictEqual([
		'/a',
		'/w',
	]);
	expect(places('cd /a || exit > /nope/x; ls')).toStrictEqual(['/a', '/w']);
	expect(places('cd /a >/dev/null 2>&1 && ls')).toStrictEqual(['/a']);
});

test('a function runs with what is set at each call', () => {
	expect(targets('f() { rm $D/$E; }; D=/a; f; E=b; f')).toStrictEqual([
		null,
		['/a/b'],
	]);
	expect(targets('f() { D=/b; return; D=/c; }; D=/a; f; rm $D')).toStrictEqual([
		['/b', '/a', '/c'],
	]);
	expect(targets('D=/a; f() { rm $D; }')).toStrictEqual([null]);
	// Before its definition there is no f.
	expect(places('f; ls; f() { cd /a; }')).toStrictEqual(['/w', '/a']);
	// Another shell, or zsh itself, calls these with anything set.
	for (const command of [
		'f() { rm "$D"; }; D=/a; f; export -f f',
		'TRAPZERR() { rm "$D"; }; D=/a; TRAPZERR',
	])
		expect(targets(command), command).toContainEqual(null);
});

test('a trap can run in every state from where it is set', () => {
	expect(targets("D=/a; trap 'rm $D' EXIT")).toStrictEqual([['/a']]);
	expect(targets("D=/a; trap -- 'rm $D' EXIT; D=/b")).toStrictEqual([
		['/a', '/b'],
	]);
	// The second mktemp can fail after the first set the trap.
	expect(
		targets(
			"for i in 1 2; do D=$(mktemp -d) || exit; trap 'rm $D/x' EXIT; done",
		),
	).toStrictEqual([null]);
	expect(targets("(D=/a; trap 'rm $D' EXIT); D=/b")).toStrictEqual([
		['/a', '/b'],
	]);
	// With functrace or errtrace a subshell runs these too.
	expect(targets("D=/a; trap 'rm $D' ERR")).toStrictEqual([null]);
});

test('the directory is each one the shell may be in', () => {
	expect(places('cd /a && ls')).toStrictEqual(['/a']);
	expect(places('chdir /a && ls')).toStrictEqual(['/a']);
	expect(places('cd b; ls')).toStrictEqual(['/w/b', '/w']);
	expect(places('(cd /a); ls')).toStrictEqual(['/w']);
	for (const command of [
		'cd "$A" && ls',
		'cd - && ls',
		'cd .. && ls',
		'pushd /a && ls',
		'. ./env.sh; ls',
	])
		expect(places(command), command).toBeNull();
});
