// Whether the API error that ended Claude's turn was its account's usage limit,
// and when that limit resets. Claude's hook gives the error and the text Claude
// showed, never a reset time of its own.

import type {UsageLimit} from './agent-screen.ts';
import {formatReset} from './brigade/format.ts';
import type {Room} from './brigade/room.ts';
import type {ClaudeStatusInfo} from './claude-status.ts';

/** An API error that ended Claude's last turn. */
export type TurnFailure = {
	/** Claude's name for it, such as `rate_limit` or `server_error`. */
	error: string;
	message: string | null;
	/** When it happened, in ms. */
	at: number;
};

export function turnFailure(hook: ClaudeStatusInfo): TurnFailure | null {
	const {status, error, errorMessage, lastUpdate} = hook;
	return status === 'error' && error !== undefined && lastUpdate !== undefined
		? {error, message: errorMessage ?? null, at: lastUpdate}
		: null;
}

/** A usage limit and a short throttle both come as this error. */
export const mayBeLimit = ({error}: TurnFailure): boolean =>
	error === 'rate_limit';

const LIMIT_MESSAGE = /\bhit your\b.*\blimit\b/i;
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
// `resets 3am (America/New_York)`, `resets Mon 12:00am`. Any other form is
// left unread.
const RESETS =
	/\bresets (?:(sun|mon|tue|wed|thu|fri|sat) )?(\d{1,2})(?::(\d{2}))? ?([ap])m(?: \(([\w+\-/]+)\))?\s*(?:$|[·.\n])/i;

const MINUTE = 60_000;
const DAY = 24 * 60;

/** The weekday and the minute of the day a clock in `timeZone` shows. */
function clockIn(timeZone: string | undefined, at: number) {
	const parts = new Intl.DateTimeFormat('en-US', {
		timeZone,
		weekday: 'short',
		hour: 'numeric',
		minute: 'numeric',
		hourCycle: 'h23',
	}).formatToParts(at);
	const part = (type: string) =>
		parts.find(found => found.type === type)?.value ?? '';
	return {
		day: DAYS.indexOf(part('weekday').toLowerCase()),
		minute: Number(part('hour')) * 60 + Number(part('minute')),
	};
}

/** The first such time after the turn ended. */
function resetIn(message: string, stoppedAt: number): Date | null {
	const match = RESETS.exec(message);
	if (!match) return null;
	const [, day, hour, minute, half, timeZone] = match;
	const wanted =
		((Number(hour) % 12) + (half!.toLowerCase() === 'p' ? 12 : 0)) * 60 +
		Number(minute ?? 0);
	const next = (Math.floor(stoppedAt / MINUTE) + 1) * MINUTE;
	try {
		const from = clockIn(timeZone, next);
		const days = day ? (DAYS.indexOf(day.toLowerCase()) - from.day + 7) % 7 : 0;
		const cycle = (day ? 7 : 1) * DAY;
		const ahead = (days * DAY + wanted - from.minute + cycle) % cycle;
		const reset = next + ahead * MINUTE;
		// The clocks may change on the way there.
		const off = wanted - clockIn(timeZone, reset).minute;
		return new Date(reset + (((off + DAY * 1.5) % DAY) - DAY / 2) * MINUTE);
	} catch {
		// Not a time zone this system knows.
		return null;
	}
}

/**
 * The usage limit behind `failure`, or null when it was none. The room brigade
 * reads on the account decides; Claude's own text does where brigade can't
 * tell, which is also what null for `room` says.
 */
export function limitBehind(
	failure: TurnFailure,
	room: Room | null,
	now: Date,
): UsageLimit | null {
	if (!mayBeLimit(failure)) return null;
	const message = failure.message ?? '';
	const limit = (resetAt: Date | null): UsageLimit => ({
		resetText: resetAt ? formatReset(resetAt.getTime()) : '',
		resetAt,
		passed: resetAt !== null && now >= resetAt,
	});
	switch (room?.kind) {
		case 'limited': {
			return limit(
				room.until === null
					? resetIn(message, failure.at)
					: new Date(room.until),
			);
		}

		case 'free':
		case 'low': {
			return null;
		}

		case 'unknown':
		case undefined: {
			return LIMIT_MESSAGE.test(message)
				? limit(resetIn(message, failure.at))
				: null;
		}
	}
}
