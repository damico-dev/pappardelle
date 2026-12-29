import {expect, test} from 'bun:test';
import {onlyReads} from './agent-work.ts';

test('a command counts as reading only when every part of it reads', () => {
	for (const command of [
		'git status --short && git log --oneline -5',
		'cat plan.md | head -40',
		'rg "a > b" src 2>/dev/null',
		'pappardelle handoff read --page 2',
		'cd app && ls -la',
	])
		expect([command, onlyReads(command)]).toEqual([command, true]);
	for (const command of [
		'git commit -am wip',
		'echo done > notes.md',
		'cat a >> b',
		'ls && rm -rf build',
		'cat "$(make-thing)"',
		'npm test',
		'pappardelle message main --from STA-1',
	])
		expect([command, onlyReads(command)]).toEqual([command, false]);
});
