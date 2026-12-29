import {expect, test} from 'bun:test';
import {
	capacityOf,
	REPORTS,
	type OnCapacity,
} from '../../test/helpers/brigade-accounts.ts';
import {
	capacityReport,
	READ_AT,
	WEEK_RESET,
} from '../../test/helpers/brigade-reports.ts';
import type {PlacedRun} from './capacity-feed.ts';
import {capacityViewLines} from './capacity-view.ts';
import {shortReset} from './format.ts';

const NOW = READ_AT * 1000 + 3 * 60_000;
const SESSION = shortReset((READ_AT + 2 * 3600) * 1000, NOW);
const WEEK = shortReset((READ_AT + 40 * 3600) * 1000, NOW);

const drawn = (capacity: OnCapacity, width = 74) =>
	capacityViewLines(capacity, {
		width,
		now: NOW,
		spaceName: key => (key === 'main' ? 'sous-chef' : key),
		home: '/home/me',
	}).map(line => line.map(({text}) => text).join(''));

const run = (over: Partial<PlacedRun>): PlacedRun => ({
	id: 'sol-000001',
	agent: 'sol',
	account: 'codex',
	state: 'running',
	startedAt: NOW - 4 * 60_000,
	cwd: '/brigade/worktrees/sol-000001',
	startedIn: null,
	space: null,
	...over,
});

const collapse = (line: string) => line.replaceAll(/\s+/g, ' ').trim();

test('every window of every account has its share and reset, and each account the age of its reading', () => {
	const lines = drawn(capacityOf(REPORTS.free));
	expect(lines.map(line => collapse(line)).slice(0, 13)).toStrictEqual([
		'claude free · read 3m ago',
		`all models 7d ██████████░░░░░░░░░░ 50% resets ${WEEK}`,
		`fable 7d █░░░░░░░░░░░░░░░░░░░ 4% resets ${WEEK}`,
		'',
		'codex free · read 3m ago',
		`all models 5h █░░░░░░░░░░░░░░░░░░░ 6% resets ${SESSION}`,
		`all models 7d █░░░░░░░░░░░░░░░░░░░ 2% resets ${WEEK}`,
		'',
		'agy free · read 3m ago',
		`gemini 5h █░░░░░░░░░░░░░░░░░░░ 7% resets ${SESSION}`,
		`gemini 7d █░░░░░░░░░░░░░░░░░░░ 7% resets ${WEEK}`,
		`claude and gpt 5h ░░░░░░░░░░░░░░░░░░░░ 0% resets ${SESSION}`,
		`claude and gpt 7d ░░░░░░░░░░░░░░░░░░░░ 0% resets ${WEEK}`,
	]);
	expect(lines).toContain('  serving muse-glimmer-1.5-30b');
});

test('the bars of all accounts start in one column', () => {
	const bars = drawn(capacityOf(REPORTS.free))
		.map(line => line.search(/[█░]/))
		.filter(at => at >= 0);
	expect(bars).toHaveLength(8);
	expect(new Set(bars).size).toBe(1);
});

test('a quota with no window is shown by its name', () => {
	const report = capacityReport({
		codex: {quotas: [{name: 'Credits', used: 0.12}]},
	});
	for (const width of [74, 42])
		expect(
			drawn(capacityOf(report), width).some(line => /credits .*12%/.test(line)),
		).toBe(true);
});

test('a long quota name leaves the shares and reset times whole', () => {
	const report = capacityReport({
		codex: {
			quotas: [
				{
					name: 'Ordinary usage (workspace owner credits depleted)',
					used: 1,
					resets_at: WEEK_RESET,
				},
			],
		},
	});
	for (const width of [60, 36]) {
		const lines = drawn(capacityOf(report), width);
		expect(lines.find(line => line.includes('ordinary'))).toMatch(/… .*100% /);
		expect(Math.max(...lines.map(({length}) => length))).toBeLessThanOrEqual(
			width,
		);
	}
});

test('a long account name leaves how long each run has been going', () => {
	const runs = [run({account: 'claude-personal-account'}), run({})];
	const lines = drawn(capacityOf(REPORTS.free, {runs}), 40).filter(line =>
		line.startsWith('  sol-000001'),
	);
	expect(lines).toHaveLength(2);
	for (const line of lines) {
		expect(line).toContain('running 4m');
		expect(line.trimEnd().length).toBeLessThanOrEqual(40);
	}
	expect(lines[0]).toMatch(/cl.*….*nt/);
});

test('a wrapped directory keeps its spaces', () => {
	const cwd = '/dev/workspace with spaces /suffix/project';
	const lines = drawn(capacityOf(REPORTS.free, {runs: [run({cwd})]}), 36);
	const at = lines.findIndex(line => line.includes('sol-000001'));
	expect(
		lines
			.slice(at + 1)
			.map(line => line.slice(4))
			.join(''),
	).toBe(cwd);
});

test('a limit says its cause and end once, however many models it is on', () => {
	const lines = drawn(capacityOf(REPORTS.limited));
	expect(
		lines.filter(line => line.includes('is used up')).map(line => line.trim()),
	).toStrictEqual([
		`limited until ${SESSION}: the 5h window is used up`,
		`gemini limited until ${WEEK}: the 7d window is used up`,
	]);
});

test('a limit from a message shows the message, and what ends it without a reset time', () => {
	const limited = (limit: Record<string, unknown>) =>
		drawn(
			capacityOf(
				capacityReport({
					codex: {limit: {since: READ_AT, message: 'slow\ndown', ...limit}},
				}),
			),
		).find(line => line.includes('slow down'));
	expect(limited({retry_at: READ_AT + 2 * 3600})).toBe(
		`  limited, no reset time, brigade tries again ${SESSION}: slow down`,
	);
	expect(limited({probe: 'sol-000009'})).toBe(
		'  limited, brigade run sol-000009 is trying it: slow down',
	);
});

test('a run is named by its space, or by its directory when no space holds it', () => {
	const lines = drawn(
		capacityOf(REPORTS.free, {
			runs: [
				run({space: 'demo-1', startedIn: '/worktrees/demo-1'}),
				run({id: 'neon-000002', state: 'waiting', space: 'main'}),
				run({id: 'opus-000003', startedIn: '/home/me/elsewhere'}),
				run({id: 'opus-000004'}),
			],
		}),
		90,
	);
	expect(
		lines.slice(lines.indexOf('Runs') + 1).map(line => collapse(line)),
	).toStrictEqual([
		'sol-000001 codex running 4m demo-1',
		'neon-000002 codex waiting 4m sous-chef',
		'opus-000003 codex running 4m ~/elsewhere',
		'opus-000004 codex running 4m /brigade/worktrees/sol-000001',
	]);
});

test('what could not be read is said beside what was read before', () => {
	const lines = drawn(
		capacityOf(REPORTS.free, {
			problems: {accounts: 'bad roster', refresh: 'timed out', runs: 'broken'},
			refreshFailures: [{account: 'agy', message: 'logged out'}],
		}),
	);
	expect(lines.slice(0, 2)).toStrictEqual([
		"brigade can't be read: bad roster",
		'The refresh failed: timed out',
	]);
	expect(lines).toContain('  not refreshed: logged out');
	expect(lines).toContain("  The runs can't be read: broken");
	expect(lines.some(line => line.startsWith('codex'))).toBe(true);
});

test('lines fit a narrow view, where the bars go before the numbers', () => {
	for (const [name, report] of Object.entries(REPORTS)) {
		const capacity = capacityOf(report, {runs: [run({space: 'demo-1'})]});
		for (let width = 42; width <= 90; width++)
			for (const line of drawn(capacity, width))
				expect(line.length, `${name} ${width}: ${line}`).toBeLessThanOrEqual(
					width,
				);
	}

	// A phone's popup.
	const phone = drawn(
		capacityOf(REPORTS.free, {
			runs: [run({cwd: `/home/${'x'.repeat(40)}/end`})],
		}),
		36,
	);
	expect(phone.find(line => line.includes('claude and gpt 7d'))).toEndWith(
		`  0%  ${WEEK}`,
	);
	expect(phone.at(-1)).toEndWith('/end');
	expect(Math.max(...phone.map(({length}) => length))).toBeLessThanOrEqual(36);

	const narrow = drawn(capacityOf(REPORTS.free), 42);
	expect(narrow.find(line => line.includes('claude and gpt 5h'))).toBe(
		`  claude and gpt 5h   0%  resets ${SESSION}`,
	);
});
