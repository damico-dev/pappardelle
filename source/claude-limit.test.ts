import {expect, test} from 'bun:test';
import {limitBehind, type TurnFailure} from './claude-limit.ts';

// A Monday.
const STOPPED = new Date(2026, 11, 28, 15, 50);
const failed = (message: string | null, error = 'rate_limit'): TurnFailure => ({
	error,
	message,
	at: STOPPED.getTime(),
});
const resetOf = (message: string) =>
	limitBehind(failed(message), null, STOPPED)?.resetAt;

test("where brigade can't tell, Claude's text says whether it was the limit, and the reset only if it names one", () => {
	expect(resetOf("You've hit your session limit · resets 9:05pm")).toEqual(
		new Date(2026, 11, 28, 21, 5),
	);
	expect(resetOf("You've hit your session limit · resets 3:45pm")).toEqual(
		new Date(2026, 11, 29, 15, 45),
	);
	expect(resetOf("You've hit your weekly limit · resets Mon 12:00am")).toEqual(
		new Date(2027, 0, 4, 0, 0),
	);
	expect(resetOf("You've hit your session limit · resets 1am (Nowhere)")).toBe(
		null,
	);
	expect(resetOf("You've hit your monthly spend limit")).toBe(null);
	expect(resetOf('API Error: Rate limit reached')).toBeUndefined();
	expect(
		limitBehind(
			failed("You've hit your session limit", 'server_error'),
			{kind: 'limited', until: null},
			STOPPED,
		),
	).toBe(null);
});

test.each([
	[
		"You've hit your 5-hour limit · resets 12:40am (America/New_York)",
		'2026-12-28T20:50:00Z',
		'2026-12-29T05:40:00Z',
	],
	[
		"You've hit your Opus limit · resets 3pm (Asia/Tokyo). /model to switch models.",
		'2026-12-28T20:50:00Z',
		'2026-12-29T06:00:00Z',
	],
	[
		"You've hit your weekly limit · resets Mon 9am (America/New_York)",
		// The Friday before the clocks go forward.
		'2027-03-12T20:00:00Z',
		'2027-03-15T13:00:00Z',
	],
])('%s, said at %s, is %s', (message, stopped, reset) => {
	const at = Date.parse(stopped);
	expect(
		limitBehind(
			{error: 'rate_limit', message, at},
			null,
			new Date(at),
		)?.resetAt?.toISOString(),
	).toBe(new Date(reset).toISOString());
});

test('a limit that has reset is none, by the text or by brigade', () => {
	const failure = failed("You've hit your session limit · resets 9:05pm");
	const before = new Date(2026, 11, 28, 21, 4);
	const after = new Date(2026, 11, 28, 21, 5);
	expect(limitBehind(failure, null, before)).not.toBe(null);
	expect(limitBehind(failure, null, after)).toBe(null);
	const room = {kind: 'limited', until: after.getTime()} as const;
	expect(limitBehind(failure, room, before)).not.toBe(null);
	expect(limitBehind(failure, room, after)).toBe(null);
});

test("brigade's room on the account decides over Claude's text", () => {
	const until = new Date(2026, 11, 28, 18, 0);
	expect(
		limitBehind(
			failed('API Error: Rate limit reached'),
			{kind: 'limited', until: until.getTime()},
			STOPPED,
		)?.resetAt,
	).toEqual(until);
	expect(
		limitBehind(
			failed("You've hit your session limit · resets 9:05pm"),
			{kind: 'free'},
			STOPPED,
		),
	).toBe(null);
});
