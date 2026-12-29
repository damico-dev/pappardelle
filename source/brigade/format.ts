// Capacity as `pappardelle capacity` prints it, for people and as JSON.

import type {
	BrigadeAccount,
	BrigadeOutcome,
	CapacityReading,
	Limit,
	Quota,
} from './port.ts';
import type {ProfileRoom, Room, UnknownRoom} from './room.ts';

const HOUR = 60;
const DAY = 24 * HOUR;

/** `5h`, `7d`; undefined for a window of unknown length. */
export function windowLabel(minutes: number | null): string | undefined {
	if (minutes === null) return undefined;
	if (minutes % DAY === 0) return `${minutes / DAY}d`;
	return minutes % HOUR === 0 ? `${minutes / HOUR}h` : `${minutes}m`;
}

const localTime = new Intl.DateTimeFormat('en-US', {
	weekday: 'short',
	month: 'short',
	day: 'numeric',
	hour: '2-digit',
	minute: '2-digit',
	hourCycle: 'h23',
});

/** A reset in local time: `Wed Dec 30 02:00`. */
export function formatReset(at: number): string {
	return localTime.format(at).replaceAll(',', '');
}

/** Rounded down, so it reads 80% only for a low window and 100% only for one used up. */
export function formatUsed(used: number): string {
	// brigade gives four places; the inner rounding undoes 0.57 * 100 = 56.99….
	return `${Math.floor(Math.round(used * 10_000) / 100)}% used`;
}

const WHY_UNKNOWN: Record<UnknownRoom, string> = {
	off: 'brigade is off',
	'not-installed': "brigade wasn't found",
	unreadable: "brigade can't be read",
	'no-match': 'no brigade account matches it',
	'no-agent': 'brigade has no agent of its brigade_agent name',
	ambiguous: 'its brigade_agent runs on several accounts',
	'no-model': 'it names no model, and some have less room',
	'other-account': 'its own login or server, needs brigade_agent',
	'not-read': 'its quotas were never read',
	'no-window': 'no quota window read that covers it',
};

export function formatRoom(room: Room): string {
	switch (room.kind) {
		case 'free':
		case 'low': {
			return room.kind;
		}

		case 'limited': {
			return room.until === null
				? 'limited, with no reset time'
				: `limited until ${formatReset(room.until)}`;
		}

		case 'unknown': {
			return `unknown: ${WHY_UNKNOWN[room.why]}`;
		}
	}
}

export type CapacityReport = {
	outcome: BrigadeOutcome<CapacityReading>;
	profiles: ProfileRoom[];
};

export function formatCapacity(
	{outcome, profiles}: CapacityReport,
	now: number,
): string {
	const reading = outcome.kind === 'read' ? outcome.reading : undefined;
	return [
		...(reading?.accounts.flatMap(account => [
			...accountLines(account, now),
			'',
		]) ?? []),
		...(reading && reading.refreshFailures.length > 0
			? [
					...reading.refreshFailures.map(
						({account, message}) =>
							`${account} was not refreshed: ${oneLine(message)}`,
					),
					'',
				]
			: []),
		...profileLines(profiles),
	].join('\n');
}

const oneLine = (text: string): string => text.replaceAll(/\s+/g, ' ').trim();

function accountLines(account: BrigadeAccount, now: number): string[] {
	const {name, quotasReadAt, quotas, limits, serving} = account;
	return [
		quotasReadAt === null
			? name
			: `${name}, read ${minutesSince(quotasReadAt, now)} min ago`,
		...quotas.map(quota => `  ${formatQuota(quota)}`),
		...limits.map(limit => `  ${formatLimit(limit)}`),
		...(serving.length > 0 ? [`  serving ${serving.join(', ')}`] : []),
	];
}

function formatQuota({name, windowMinutes, used, resetsAt}: Quota): string {
	return [
		[name, windowLabel(windowMinutes)].filter(Boolean).join(' '),
		`${formatUsed(used)}${resetsAt === null ? '' : `, resets ${formatReset(resetsAt)}`}`,
	].join(': ');
}

function formatLimit({model, cause, lifts}: Limit): string {
	const what =
		cause.kind === 'message'
			? oneLine(cause.text)
			: [cause.name, windowLabel(cause.windowMinutes)]
					.filter(Boolean)
					.join(' ');
	return `limited${model === null ? '' : ` on ${model}`}, ${formatLifts(lifts)}: ${what}`;
}

function formatLifts(lifts: Limit['lifts']): string {
	switch (lifts.kind) {
		case 'at': {
			return `until ${formatReset(lifts.at)}`;
		}

		case 'retry': {
			return `no reset time, brigade tries again ${formatReset(lifts.at)}`;
		}

		case 'probe': {
			return `brigade run ${lifts.run} is trying it`;
		}
	}
}

function profileLines(profiles: readonly ProfileRoom[]): string[] {
	const widest = Math.max(...profiles.map(({profile}) => profile.length));
	return profiles.map(({profile, account, model, room}) =>
		[
			profile.padEnd(widest),
			formatRoom(room),
			...(account === null
				? []
				: [`(${model === null ? account : `${model} on ${account}`})`]),
		].join('  '),
	);
}

const iso = (at: number | null): string | null =>
	at === null ? null : new Date(at).toISOString();

const minutesSince = (at: number, now: number): number =>
	Math.max(0, Math.round((now - at) / 60_000));

/** The report as plain data, its times in ISO 8601 and the age of each reading in minutes. */
export function capacityJson(
	{outcome, profiles}: CapacityReport,
	now: number,
): unknown {
	const reading = outcome.kind === 'read' ? outcome.reading : undefined;
	return {
		brigade: outcome.kind,
		...(outcome.kind === 'unreadable' ? {reason: outcome.reason} : {}),
		profiles: profiles.map(({quotas, room, ...profile}) => ({
			...profile,
			room: room.kind === 'limited' ? {...room, until: iso(room.until)} : room,
			...readingJson(quotas, profile.quotasReadAt, now),
		})),
		accounts: (reading?.accounts ?? []).map(({quotas, limits, ...account}) => ({
			...account,
			...readingJson(quotas, account.quotasReadAt, now),
			limits: limits.map(({lifts, ...limit}) => ({
				...limit,
				lifts: lifts.kind === 'probe' ? lifts : {...lifts, at: iso(lifts.at)},
			})),
		})),
		refreshFailures: reading?.refreshFailures ?? [],
	};
}

function readingJson(
	quotas: readonly Quota[],
	quotasReadAt: number | null,
	now: number,
) {
	return {
		quotas: quotas.map(quota => ({...quota, resetsAt: iso(quota.resetsAt)})),
		quotasReadAt: iso(quotasReadAt),
		quotasAgeMinutes:
			quotasReadAt === null ? null : minutesSince(quotasReadAt, now),
	};
}
