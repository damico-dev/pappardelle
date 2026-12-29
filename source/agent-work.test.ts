import {expect, test} from 'bun:test';
import {onlyReads} from './agent-work.ts';

test('a command counts as reading only when every part of it reads', () => {
	for (const command of [
		'git status --short && git log --oneline -5',
		'cat plan.md | head -40',
		'rg "a > b" src 2>/dev/null',
		'pappardelle handoff read --page 2',
		'cd app && ls -la',
		'git diff 2>&1 | head',
	])
		expect([command, onlyReads(command)]).toEqual([command, true]);
	for (const command of [
		'git commit -am wip',
		'echo done > notes.md',
		'cat a >> b',
		'ls && rm -rf build',
		'cat "$(make-thing)"',
		'npm test',
		'cat a & rm b',
		'env CI=1 make deploy',
		'pappardelle message main --from STA-1',
		'sort -o names.txt names.txt',
		'fd -e log -x rm',
		'git diff --output=wip.patch',
	])
		expect([command, onlyReads(command)]).toEqual([command, false]);
});
