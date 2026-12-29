import {execFileSync} from 'node:child_process';
import {mkdir, stat, utimes, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {handoffFacts, told} from '../test/helpers/handoff-facts.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import type {TimedEvent} from './conversation.ts';
import {
	eventsWithin,
	findSkill,
	handoffPages,
	ignoredDocuments,
	parseIssue,
	patchedFiles,
	saveHandoff,
	uncommittedPatch,
	worktreeChanges,
} from './handoff-facts.ts';
import {
	pagesOf,
	renderConversation,
	renderHandoff,
	type HandoffSkill,
} from './handoff.ts';

test('when not all that was said fits, the task and the newest messages stay', () => {
	const middle = Array.from({length: 40}, (_, n) =>
		told(`middle ${n} ${'x'.repeat(2000)}`, 'STA-9'),
	);
	const text = renderHandoff(
		handoffFacts([told('THE TASK'), ...middle, told('THE LAST WORD')]),
	);
	expect(text).toContain('THE TASK');
	expect(text).toContain('THE LAST WORD');
	expect(text).toContain('middle 39');
	expect(text).not.toContain('middle 1 ');
	expect(text).toMatch(/\d+ messages left out here/);
});

test('a long message is cut in the handoff and whole in the conversation', () => {
	const pasted = `${'spec '.repeat(6000)}THE END`;
	const facts = handoffFacts([told(pasted)]);
	expect(renderHandoff(facts)).not.toContain('THE END');
	expect(renderConversation(facts.parts)).toContain(pasted);
});

test("an earlier switch's order to read its handoff is not handed on as said", () => {
	const text = renderHandoff(
		handoffFacts([
			told('PAINT IT RED'),
			told('First call space_handoff_read', 'pappardelle'),
			told('kid-1 is idle', 'pappardelle'),
		]),
	);
	expect(text).toContain('kid-1 is idle');
	expect(text).not.toContain('First call space_handoff_read');
});

test('without an issue the task is what the space was opened with, and the handoff says so', () => {
	const events = [
		told('You take over its work', 'pappardelle'),
		told('PAINT IT RED'),
		told('and quickly'),
	];
	const text = renderHandoff(handoffFacts(events, {issue: null}));
	expect(text).toMatch(
		/## The task\n\nNo issue could be read[^\n]*\n> PAINT IT RED\n\n## /,
	);
});

test('an unanswered question is handed on as a question, with its options', () => {
	const text = renderHandoff(
		handoffFacts([told('go')], {
			stopped: {
				kind: 'question',
				questions: [{question: 'Which database?', options: ['one', 'two']}],
			},
		}),
	);
	expect(text).toContain('Which database?');
	expect(text).toContain('  - two');
	expect(text).toContain('do not choose the answer yourself');
});

test('the skill section says whose text the new agent works by', () => {
	const section = (found: Partial<HandoffSkill>) =>
		renderHandoff(
			handoffFacts([told('go')], {
				skill: {name: 'ship', args: 'STA-1', own: null, old: null, ...found},
			}),
		);
	expect(section({own: '/skills/ship/SKILL.md'})).toContain(
		'You have it as `$ship`',
	);
	expect(section({old: '/old/SKILL.md'})).toContain(
		"You don't have this skill. Its text",
	);
	expect(section({})).toContain('its text could not be found');
});

test('a copied conversation is not told again', () => {
	const text = renderHandoff(
		handoffFacts([told('THE TASK')], {covers: 'pending', draft: 'half a sent'}),
	);
	expect(text).not.toContain('THE TASK');
	expect(text).toContain('half a sent');
});

test('pages put together are the whole text', () => {
	const text = Array.from({length: 900}, (_, n) => `line ${n}`).join('\n');
	const pages = pagesOf(text, 1000);
	expect(pages.length).toBeGreaterThan(5);
	expect(pages.every(page => page.length <= 1001)).toBe(true);
	expect(pages.join('')).toBe(text);
});

test('a stint leaves out what an earlier part already has', () => {
	const event = (hour: number): TimedEvent => ({
		kind: 'replied',
		text: String(hour),
		at: `2026-01-01T${hour}:00:00.000Z`,
	});
	const conversation = {
		events: [event(10), event(12), event(14)],
		progress: [],
		timers: [],
		undelivered: [],
	};
	const within = (begun: string | null, ended: string, last: boolean) =>
		eventsWithin(conversation, {begun, ended}, last).events.map(each =>
			each.kind === 'replied' ? each.text : '',
		);
	expect(within(null, '2026-01-01T11:00:00Z', false)).toEqual(['10']);
	expect(within('2026-01-01T11:00:00Z', '2026-01-01T13:00:00Z', true)).toEqual([
		'12',
		'14',
	]);
});

test('an issue is read from what each tracker prints', () => {
	expect(
		parseIssue('beads', [
			{
				title: 'T',
				status: 'open',
				description: 'D',
				acceptance_criteria: 'A',
			},
		]),
	).toEqual({
		title: 'T',
		status: 'open',
		description: 'D\n\nAcceptance criteria:\nA',
	});
	expect(
		parseIssue('jira', {
			fields: {
				summary: 'T',
				status: {name: 'To Do'},
				description: {
					type: 'doc',
					content: [
						{type: 'paragraph', content: [{type: 'text', text: 'one'}]},
						{type: 'paragraph', content: [{type: 'text', text: 'two'}]},
					],
				},
			},
		}),
	).toEqual({title: 'T', status: 'To Do', description: 'one\ntwo'});
	expect(parseIssue('linear', 'no such issue')).toBeNull();
});

async function worktree(): Promise<{
	dir: string;
	git: (...args: string[]) => string;
}> {
	const dir = tempDir('handoff-');
	const git = (...args: string[]) =>
		execFileSync(
			'git',
			['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
			{cwd: dir, encoding: 'utf8'},
		);
	git('init', '-q');
	await writeFile(path.join(dir, 'kept.txt'), 'one\n');
	git('add', '.');
	git('commit', '-qm', 'first');
	return {dir, git};
}

test('the patch has new and changed files and leaves what was staged as it was', async () => {
	const {dir, git} = await worktree();
	await writeFile(path.join(dir, 'staged.txt'), 'staged\n');
	git('add', 'staged.txt');
	await writeFile(path.join(dir, 'kept.txt'), 'two\n');
	await writeFile(path.join(dir, 'new.txt'), 'new\n');
	const before = git('status', '--porcelain');
	const patch = await uncommittedPatch(dir);
	expect(git('status', '--porcelain')).toBe(before);
	for (const line of ['+staged', '+two', '-one', '+new'])
		expect(patch).toContain(line);
	expect(await worktreeChanges(dir)).toHaveLength(3);
});

test('a handoff is private, and tells the uncommitted files that are gone from those that changed', async () => {
	const {dir, git} = await worktree();
	await writeFile(path.join(dir, 'kept.txt'), 'two\n');
	await writeFile(path.join(dir, 'new.txt'), 'new\n');
	const handoff = path.join(tempDir('handoff-'), 'one');
	await saveHandoff(handoff, {
		facts: handoffFacts([told('go')]),
		patch: await uncommittedPatch(dir),
		skill: null,
	});
	const access = async (file: string) => {
		const {mode} = await stat(file);
		return mode & 0o777;
	};

	expect(await access(handoff)).toBe(0o700);
	expect(await access(path.join(handoff, 'handoff.md'))).toBe(0o600);
	expect(await handoffPages(handoff, 'skill')).toBeNull();
	expect(await handoffPages(handoff, 'handoff')).toHaveLength(1);
	const same = {lost: [], changed: []};
	expect(await patchedFiles(handoff, dir)).toEqual(same);
	git('add', 'new.txt');
	git('commit', '-qm', 'the new file');
	expect(await patchedFiles(handoff, dir)).toEqual(same);
	await writeFile(path.join(dir, 'new.txt'), 'other\n');
	git('checkout', '-q', 'kept.txt');
	expect(await patchedFiles(handoff, dir)).toEqual({
		lost: ['kept.txt'],
		changed: ['new.txt'],
	});
});

test('the patch applies to the commit it names', async () => {
	const {dir, git} = await worktree();
	await writeFile(path.join(dir, 'kept.txt'), 'two\n');
	const patch = path.join(tempDir('handoff-'), 'uncommitted.patch');
	await writeFile(patch, await uncommittedPatch(dir));
	git('checkout', '-q', 'kept.txt');
	git('apply', patch);
	expect(git('diff')).toContain('+two');
});

test('a plan git ignores is found however it was written, and what was there before is not', async () => {
	const {dir, git} = await worktree();
	const checkout = path.join(tempDir('handoff-'), 'space');
	await writeFile(path.join(dir, '.gitignore'), 'plans/\nnode_modules/\n');
	git('add', '.');
	git('commit', '-qm', 'ignore');
	git('worktree', 'add', '-q', checkout);
	for (const name of ['old.md', 'new.md', 'node_modules/x/readme.md']) {
		const file = path.join(checkout, 'plans', name);
		await mkdir(path.dirname(file), {recursive: true});
		await writeFile(file, 'plan');
	}

	await utimes(path.join(checkout, 'plans', 'old.md'), 1, 1);
	expect(await ignoredDocuments(checkout)).toEqual([
		path.join(checkout, 'plans', 'new.md'),
	]);
});

test('a skill is found where the new CLI looks for it, not where the old one did', async () => {
	const home = tempDir('handoff-');
	const install = async (...parts: string[]) => {
		const file = path.join(home, ...parts, 'SKILL.md');
		await mkdir(path.dirname(file), {recursive: true});
		await writeFile(file, '# skill');
		return file;
	};

	const ship = await install('.claude', 'skills', 'ship');
	const shared = await install('.agents', 'skills', 'plan');
	const plugin = await install(
		'.claude',
		'plugins',
		'cache',
		'market',
		'team',
		'1.0',
		'skills',
		'go',
	);
	const codex = {cli: 'codex', dir: path.join(home, '.codex'), home} as const;
	const claude = {
		cli: 'claude',
		dir: path.join(home, '.claude'),
		home,
	} as const;
	const agy = {
		cli: 'agy',
		dir: path.join(home, '.gemini', 'antigravity-cli'),
		home,
	} as const;
	const agyPlugin = await install(
		'.gemini',
		'config',
		'plugins',
		'team',
		'skills',
		'go',
	);
	await writeFile(
		path.join(home, '.gemini', 'config', 'skills.json'),
		JSON.stringify({entries: [{path: path.join(home, '.claude', 'skills')}]}),
	);
	const nowhere = path.join(home, 'worktree');
	expect(await findSkill(agy, nowhere, 'team:go')).toBe(agyPlugin);
	expect(await findSkill(agy, nowhere, 'ship')).toBe(ship);
	expect(await findSkill(codex, nowhere, 'ship')).toBeNull();
	expect(await findSkill(codex, nowhere, 'plan')).toBe(shared);
	expect(await findSkill(claude, nowhere, 'team:go')).toBe(plugin);
	expect(await findSkill(claude, nowhere, '../ship')).toBeNull();
});
