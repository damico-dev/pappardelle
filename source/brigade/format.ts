// Capacity as `pappardelle capacity` prints it, for people and as JSON.

import type {
	BrigadeAccount,
	BrigadeOutcome,
	CapacityReading,
	Limit,
	Quota,
} from './port.ts';
import type {ProfileRoom} from './profile-rooms.ts';
import type {AgentRooms, Room, UnknownRoom} from './room.ts';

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

/** The parts of a local time by name, since macOS writes `at` before the time. */
const partsOf = (at: number) =>
	new Map(localTime.formatToParts(at).map(({type, value}) => [type, value]));

/** A reset in local time: `Wed Dec 30 02:00`. */
export function formatReset(at: number): string {
	const part = partsOf(at);
	return `${part.get('weekday')} ${part.get('month')} ${part.get('day')} ${part.get('hour')}:${part.get('minute')}`;
}

const DAY_MS = DAY * 60_000;

/** The widest `shortReset` is. */
export const SHORT_RESET_WIDTH = 'Wed 02:00'.length;

/** A reset where there is little room: `14:20` today, `Wed 02:00` within the week, `Jan 12` after it. */
export function shortReset(at: number, now: number): string {
	const part = partsOf(at);
	const time = `${part.get('hour')}:${part.get('minute')}`;
	if (new Date(at).toDateString() === new Date(now).toDateString()) return time;
	// A weekday a full week away would read as today's.
	return Math.abs(at - now) < 6 * DAY_MS
		? `${part.get('weekday')} ${time}`
		: `${part.get('month')} ${part.get('day')}`;
}

/** How long ago, or for how long: `<1m`, `45m`, `3h`, `2d`. */
export function formatSpan(ms: number): string {
	const minutes = Math.floor(ms / 60_000);
	if (minutes < 1) return '<1m';
	if (minutes < HOUR) return `${minutes}m`;
	return minutes < DAY
		? `${Math.floor(minutes / HOUR)}h`
		: `${Math.floor(minutes / DAY)}d`;
}

/** Rounded down, so it reads 80% only for a low window and 100% only for one used up. */
export function formatShare(used: number): string {
	// brigade gives four places; the inner rounding undoes 0.57 * 100 = 56.99….
	return `${Math.floor(Math.round(used * 10_000) / 100)}%`;
}

export const formatUsed = (used: number): string => `${formatShare(used)} used`;

const WHY_UNKNOWN: Record<UnknownRoom, string> = {
	off: 'brigade is off',
	'not-installed': "brigade wasn't found",
	unreadable: "brigade can't be read",
	'not-read': 'no current reading of its quotas',
	'unset-var': "the roster reads a variable that isn't set",
	'unknown-state': "brigade gave a state or limit Pappardelle doesn't know",
	'no-match': 'brigade has no agent or account for its command',
	'no-agent': "brigade's roster has no agent for its model",
	ambiguous: 'its agent runs on several accounts',
	'no-model': 'it names no model, and some have less room',
	'other-account': "a login or server of its own, which brigade can't tell",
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
	agents: AgentRooms[];
	profiles: ProfileRoom[];
};

export function formatCapacity(
	{outcome, agents, profiles}: CapacityReport,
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
		...(agents.length > 0
			? ["Agents of brigade's roster", ...agentLines(agents), '']
			: []),
		'Agent profiles of the config, with the agent each stands for',
		...profileLines(profiles),
	].join('\n');
}

export const clipEnd = (text: string, width: number): string =>
	text.length <= width ? text : `${text.slice(0, width - 1)}…`;

/** Two accounts of one harness often differ only at the end. */
export function clipMiddle(text: string, width: number): string {
	if (text.length <= width) return text;
	const end = Math.floor((width - 1) / 2);
	return `${text.slice(0, width - 1 - end)}…${text.slice(text.length - end)}`;
}

export const oneLine = (text: string): string =>
	text.replaceAll(/\s+/g, ' ').trim();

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
	return `limited${model === null ? '' : ` on ${model}`}, ${formatLifts(lifts, formatReset)}: ${what}`;
}

/** When a limit ends, with its times as `formatTime` gives them. */
export function formatLifts(
	lifts: Limit['lifts'],
	formatTime: (at: number) => string,
): string {
	switch (lifts.kind) {
		case 'at': {
			return `until ${formatTime(lifts.at)}`;
		}

		case 'retry': {
			return `no reset time, brigade tries again ${formatTime(lifts.at)}`;
		}

		case 'probe': {
			return `brigade run ${lifts.run} is trying it`;
		}

		case 'unknown': {
			return "with an end Pappardelle doesn't know";
		}
	}
}

function agentLines(agents: readonly AgentRooms[]): string[] {
	return indented(
		agents.flatMap(({agent, agentClass, routes}) =>
			routes.map(({account, model, room}) => [
				agent,
				agentClass ?? '-',
				`${model} on ${account}`,
				formatRoom(room),
			]),
		),
	);
}

function profileLines(profiles: readonly ProfileRoom[]): string[] {
	return indented(
		profiles.map(({profile, agent, effort, account, room}) => [
			profile,
			agent === null ? '-' : [agent, effort].filter(Boolean).join(':'),
			account === null ? '-' : `on ${account}`,
			formatRoom(room),
		]),
	);
}

/** Lines with every column but the last padded to its widest. */
export function table(rows: readonly string[][]): string[] {
	const width = (column: number) =>
		Math.max(...rows.map(row => row[column]!.length));
	return rows.map(row =>
		row
			.map((cell, column) =>
				column === row.length - 1 ? cell : cell.padEnd(width(column)),
			)
			.join('  ')
			.trimEnd(),
	);
}

const indented = (rows: readonly string[][]): string[] =>
	table(rows).map(line => `  ${line}`);

const iso = (at: number | null): string | null =>
	at === null ? null : new Date(at).toISOString();

const minutesSince = (at: number, now: number): number =>
	Math.max(0, Math.round((now - at) / 60_000));

/** The report as plain data, its times in ISO 8601 and the age of each reading in minutes. */
export function capacityJson(
	{outcome, agents, profiles}: CapacityReport,
	now: number,
): unknown {
	const reading = outcome.kind === 'read' ? outcome.reading : undefined;
	return {
		brigade: outcome.kind,
		...(outcome.kind === 'unreadable' ? {reason: outcome.reason} : {}),
		agents: agents.map(({routes, ...agent}) => ({
			...agent,
			routes: routes.map(route => withReading(route, now)),
		})),
		profiles: profiles.map(profile => withReading(profile, now)),
		accounts: (reading?.accounts ?? []).map(({quotas, limits, ...account}) => ({
			...account,
			...readingJson(quotas, account.quotasReadAt, now),
			limits: limits.map(({lifts, ...limit}) => ({
				...limit,
				lifts: 'at' in lifts ? {...lifts, at: iso(lifts.at)} : lifts,
			})),
		})),
		refreshFailures: reading?.refreshFailures ?? [],
	};
}

/** A room as plain data, its reset in ISO 8601. */
export const roomJson = (room: Room) =>
	room.kind === 'limited' ? {...room, until: iso(room.until)} : room;

function withReading<
	Read extends {room: Room; quotas: Quota[]; quotasReadAt: number | null},
>({room, quotas, quotasReadAt, ...rest}: Read, now: number) {
	return {
		...rest,
		room: roomJson(room),
		...readingJson(quotas, quotasReadAt, now),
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
