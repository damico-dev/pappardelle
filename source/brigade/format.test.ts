import {expect, test} from 'bun:test';
import {shortReset} from './format.ts';

const at = (day: number, hour: number, minute = 0) =>
	new Date(2026, 11, day, hour, minute).getTime();

test('a reset today is its time, one this week its day and time, a later one its date', () => {
	const now = at(28, 12);
	expect(shortReset(at(28, 14, 20), now)).toBe('14:20');
	expect(shortReset(at(29, 0, 5), now)).toBe('Tue 00:05');
	expect(shortReset(at(30, 2), now)).toBe('Wed 02:00');
	expect(shortReset(at(35, 12), now)).toBe('Jan 4');
});

test('a reset on the same weekday next week is not taken for today', () => {
	expect(shortReset(at(35, 11), at(28, 12))).toBe('Jan 4');
});
