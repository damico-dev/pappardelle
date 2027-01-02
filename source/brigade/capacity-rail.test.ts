import {expect, test} from 'bun:test';
import {capacityOf, REPORTS} from '../../test/helpers/brigade-accounts.ts';
import {capacityReport, READ_AT} from '../../test/helpers/brigade-reports.ts';
import {capacityRail} from './capacity-rail.ts';
import {shortReset} from './format.ts';

const NOW = READ_AT * 1000 + 60_000;
/** The rail at 13% and at 18% of a window 200 columns wide, inside its frame. */
const NARROW = 21;
const WIDE = 32;

const railOf = (report: unknown, width: number) =>
	capacityRail(capacityOf(report), width, NOW)!;

const drawn = (report: unknown, width: number) =>
	railOf(report, width).rows.map(row => row.map(({text}) => text).join(''));

const tonesOf = (report: unknown, width: number, tone: string) =>
	railOf(report, width).rows.map(row =>
		row
			.filter(text => text.tone === tone)
			.map(({text}) => text)
			.join(' '),
	);

// The resets of the reports, in the zone the test runs in.
const SESSION = shortReset((READ_AT + 2 * 3600) * 1000, NOW);
const WEEK = shortReset((READ_AT + 40 * 3600) * 1000, NOW);

test('a row shows only the windows its account reports, and counts those that do not fit', () => {
	expect(drawn(REPORTS.free, NARROW)).toStrictEqual([
		'claude 7d 50% +1',
		'codex  5h 6% 7d 2%',
		'agy    5h 7% 7d 7% +2',
	]);
	expect(drawn(REPORTS.free, WIDE)).toStrictEqual([
		'claude  7d 50%  fable 7d 4%',
		'codex   5h 6%  7d 2%',
		'agy     gemini 5h 7%  7d 7%  +2',
	]);
});

test('a low window is kept over those with more left', () => {
	expect(drawn(REPORTS.low, NARROW + 1)[0]).toBe('claude fable 7d 91% +1');
	expect(tonesOf(REPORTS.low, NARROW, 'low')).toStrictEqual(['91%', '', '']);
});

test('a row too narrow for all of it gives up the window of a share before the count', () => {
	expect(drawn(REPORTS.low, NARROW)[0]).toBe('claude fable 91% +1');
});

test('a limited account says when it is back, and a limited model group too where that fits', () => {
	expect(drawn(REPORTS.limited, WIDE).slice(1)).toStrictEqual([
		`codex   back ${SESSION}`,
		`agy     gemini back ${WEEK}`,
	]);
	expect(drawn(REPORTS.limited, NARROW)[2]).toBe('agy    gemini limited');
	expect(drawn(REPORTS.limited, NARROW + 3)[2]).toBe(
		'agy    gemini limited +2',
	);
	expect(tonesOf(REPORTS.limited, NARROW, 'limited').slice(1)).toStrictEqual([
		`back ${SESSION}`,
		'limited',
	]);
});

test('a limit without a reset time is no more than limited', () => {
	const report = capacityReport({
		codex: {limit: {since: READ_AT, message: 'slow', retry_at: READ_AT + 600}},
	});
	expect(drawn(report, WIDE)[1]).toBe('codex   limited');
});

test('an account is back when the last of its limits is over', () => {
	const until = (hours: number) => ({
		since: READ_AT,
		message: `${hours}`,
		until: READ_AT + hours * 3600,
	});
	const report = capacityReport({
		codex: {limit: until(1), other_limits: [{limit: until(2)}]},
	});
	expect(drawn(report, WIDE)[1]).toBe(`codex   back ${SESSION}`);
});

test('an account with no windows and no limit has no row', () => {
	expect(drawn(REPORTS.free, WIDE).join('\n')).not.toContain('local');
});

test('an old reading is dim, and the box says its age', () => {
	const {age} = railOf(REPORTS.old, NARROW);
	expect(age).toBe('3h old');
	expect(tonesOf(REPORTS.old, NARROW, 'plain')).toStrictEqual(['', '', '']);
	expect(railOf(REPORTS.free, NARROW).age).toBeUndefined();
});

test('a limit shows as current beside an old reading', () => {
	const {accounts} = capacityOf(REPORTS.limited);
	const old = accounts!.map(account => ({
		...account,
		quotasReadAt: NOW - 3 * 3600_000,
	}));
	const {rows} = capacityRail(
		{...capacityOf(REPORTS.limited), accounts: old},
		NARROW,
		NOW,
	)!;
	expect(rows[1]!.at(-1)).toStrictEqual({
		text: `back ${SESSION}`,
		tone: 'limited',
	});
});

for (const [name, report] of Object.entries(REPORTS))
	test(`${name}: rows line up and fit every width from the narrowest that holds a window`, () => {
		for (let width = 21; width <= 60; width++) {
			const {rows} = railOf(report, width);
			expect(new Set(rows.map(([name]) => name!.text.length)).size).toBe(1);
			for (const row of drawn(report, width))
				expect(row.length, `${width}: ${row}`).toBeLessThanOrEqual(width);
		}
	});

test('the narrowest rail shows a whole share rather than part of one', () => {
	expect(drawn(REPORTS.free, 11)).toStrictEqual([
		'claude 50%',
		'codex  6%',
		'agy    7%',
	]);
	expect(drawn(REPORTS.low, 16)[0]).toBe('claude fable 91%');
	expect(drawn(REPORTS.low, 14)[0]).toBe('claude fa… 91%');
});

test('a limit is said whole, whatever its model is called', () => {
	const report = capacityReport({
		codex: {
			agents: [
				{
					name: 'astra',
					state: 'limited',
					limit: {model: 'gpt-6.3-astra', since: READ_AT, message: 'slow'},
				},
			],
		},
	});
	const row = (width: number) => drawn(report, width)[1];
	expect(row(24)).toBe('codex  gpt-6.3-… limited');
	expect(row(18)).toBe('codex  gp… limited');
});

test('accounts whose long names differ at the end are told apart', () => {
	const {accounts} = capacityOf(REPORTS.free);
	const [claude] = accounts!;
	const named = ['claude-personal-account', 'claude-personal-work'].map(
		name => ({...claude!, name}),
	);
	const rows = capacityRail(
		{...capacityOf(REPORTS.free), accounts: named},
		WIDE,
		NOW,
	)!.rows.map(([name]) => name!.text.trim());
	expect(rows).toStrictEqual(['claude…count', 'claude…-work']);
});

test('a quota with no window is shown by its name', () => {
	const report = capacityReport({
		codex: {quotas: [{name: 'Credits', used: 0.12}]},
	});
	expect(drawn(report, WIDE)[1]).toBe('codex   credits 12%');
});

test('there is no box before the first reading, unless brigade cannot be read', () => {
	const unread = capacityOf(REPORTS.free, {accounts: null});
	expect(capacityRail(unread, WIDE, NOW)).toBeNull();
	expect(capacityRail({kind: 'off'}, WIDE, NOW)).toBeNull();
	const {rows} = capacityRail(
		{...unread, problems: {accounts: 'broken'}},
		WIDE,
		NOW,
	)!;
	expect(rows.flat()[0]!.text).toBe("can't be read");
});
