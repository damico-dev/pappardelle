// The capacity view's lines: every account with its windows and limits, and
// the runs of brigade.

import wrapAnsi from 'wrap-ansi';
import {
	accountGroups,
	backAt,
	levelOf,
	type AccountGroup,
} from './account-groups.ts';
import type {Capacity, PlacedRun} from './capacity-feed.ts';
import type {CapacityText} from './capacity-rail.ts';
import {
	clipEnd,
	clipMiddle,
	formatLifts,
	formatShare,
	formatSpan,
	oneLine,
	shortReset,
	table,
	windowLabel,
} from './format.ts';
import {collapseHome} from '../expand-home.ts';
import {OLD_READING_MS} from './limits.ts';
import type {BrigadeAccount, Limit, Quota} from './port.ts';

export type CapacityLine = CapacityText[];

type On = Extract<Capacity, {kind: 'on'}>;

/** From here on a window line has room for its group's name when that is the whole account. */
const WIDE = 60;
const MAX_BAR = 20;
const MIN_BAR = 6;
const BEFORE_BAR = '  ';
/** The most of a window's line that the name before it takes. */
const MAX_NAME_SHARE = 0.4;

const BLANK: CapacityLine = [];

export function capacityViewLines(
	{accounts, runs, problems, refreshFailures}: On,
	{
		width,
		now,
		spaceName,
		home,
	}: {
		width: number;
		now: number;
		/** What the rail calls the space with this key. */
		spaceName: (key: string) => string;
		home: string;
	},
): CapacityLine[] {
	// Narrow, an account's rows need no room for the names of another's.
	const shared =
		width >= WIDE
			? windowColumns(
					(accounts ?? []).flatMap(account =>
						windowRows(accountGroups(account), {width, now}),
					),
					width,
				)
			: undefined;
	const said = (text: string, tone: CapacityText['tone'], indent = 0) =>
		wrapped(text, tone, {indent, width});
	const problemLines = [
		problems.accounts === undefined
			? []
			: said(`brigade can't be read: ${oneLine(problems.accounts)}`, 'low'),
		problems.refresh === undefined
			? []
			: said(`The refresh failed: ${oneLine(problems.refresh)}`, 'low'),
	].flat();
	return [
		...problemLines,
		...(problemLines.length > 0 ? [BLANK] : []),
		...(accounts === null
			? problems.accounts === undefined
				? [...said('Reading brigade…', 'dim'), BLANK]
				: []
			: accounts.flatMap(account => [
					...accountLines(account, {width, now, columns: shared}),
					...refreshFailures
						.filter(failure => failure.account === account.name)
						.flatMap(({message}) =>
							said(`not refreshed: ${oneLine(message)}`, 'low', 2),
						),
					BLANK,
				])),
		[{text: 'Runs', tone: 'name'}],
		...(problems.runs !== undefined
			? said(`The runs can't be read: ${oneLine(problems.runs)}`, 'low', 2)
			: runs === null
				? said('Reading…', 'dim', 2)
				: runs.length === 0
					? said('None going', 'dim', 2)
					: runLines(runs, {width, now, spaceName, home})),
	];
}

type Drawn = {width: number; now: number};

function accountLines(
	account: BrigadeAccount,
	{
		width,
		now,
		columns,
	}: Drawn & {columns: ReturnType<typeof windowColumns> | undefined},
): CapacityLine[] {
	const groups = accountGroups(account);
	const rows = windowRows(groups, {width, now});
	const ownColumns = columns ?? windowColumns(rows, width);
	const {quotasReadAt, serving} = account;
	const room = roomText(account, groups, now);
	const read: CapacityText | null =
		quotasReadAt === null
			? null
			: {
					text: `read ${formatSpan(now - quotasReadAt)} ago`,
					tone: now - quotasReadAt >= OLD_READING_MS ? 'low' : 'dim',
				};
	const right = read
		? [room, {text: ' · ', tone: 'dim' as const}, read]
		: [room];
	const spare = width - account.name.length - 2 - lengthOf(right);
	return [
		...(spare >= 0
			? [headLine(account.name, right, width)]
			: [
					headLine(account.name, [room], width),
					...(read ? [[{...read, text: `  ${read.text}`}]] : []),
				]),
		...rows.map(row => windowLine(row, ownColumns)),
		...groups.flatMap(group =>
			group.limits.flatMap(limit =>
				wrapped(limitText(group, limit, now), 'limited', {indent: 2, width}),
			),
		),
		...(serving.length > 0
			? wrapped(`serving ${serving.join(', ')}`, 'dim', {indent: 2, width})
			: []),
	];
}

const lengthOf = (texts: readonly CapacityText[]): number =>
	texts.reduce((sum, {text}) => sum + text.length, 0);

const headLine = (
	name: string,
	right: readonly CapacityText[],
	width: number,
): CapacityLine => [
	{text: name, tone: 'name'},
	{
		text: ' '.repeat(Math.max(1, width - name.length - lengthOf(right))),
		tone: 'plain',
	},
	...right,
];

function roomText(
	{quotas, serving}: BrigadeAccount,
	groups: readonly AccountGroup[],
	now: number,
): CapacityText {
	const limited = groups.find(({limits}) => limits.length > 0);
	if (limited)
		return {
			text: [limited.models?.short, limitedUntil(limited.limits, now)]
				.filter(Boolean)
				.join(' '),
			tone: 'limited',
		};
	if (quotas.some(quota => levelOf(quota) !== 'free'))
		return {text: 'low', tone: 'low'};
	return quotas.length > 0 || serving.length > 0
		? {text: 'free', tone: 'plain'}
		: {text: 'no current reading', tone: 'dim'};
}

function limitedUntil(limits: readonly Limit[], now: number): string {
	const at = backAt(limits);
	return at === null ? 'limited' : `limited until ${shortReset(at, now)}`;
}

type WindowRow = {
	quota: Quota;
	/** What it counts: a group of models, or its own name when it has no window. */
	of: string;
	window: string;
	reset: string;
};

const windowRows = (
	groups: readonly AccountGroup[],
	{width, now}: Drawn,
): WindowRow[] =>
	groups.flatMap(({models, quotas}) =>
		quotas.map(quota => {
			const window = windowLabel(quota.windowMinutes);
			return {
				quota,
				of: clipEnd(
					models?.full ??
						(window === undefined
							? quota.name.toLowerCase()
							: width >= WIDE
								? 'all models'
								: ''),
					Math.floor(width * MAX_NAME_SHARE),
				),
				window: window ?? '',
				reset: quota.resetsAt === null ? '' : shortReset(quota.resetsAt, now),
			};
		}),
	);

/** The widths that line up `rows`, and the bar's in what they leave of `width`. */
function windowColumns(rows: readonly WindowRow[], width: number) {
	const widest = (texts: string[]) =>
		Math.max(0, ...texts.map(({length}) => length));
	const nameWidth = widest(rows.map(row => row.of));
	const windowWidth = widest(rows.map(({window}) => window));
	const resetWidth = widest(rows.map(({reset}) => reset));
	const indent = nameWidth > 0 ? 2 + nameWidth + 1 : 2;
	const left = width - indent - windowWidth - ' 100%'.length - resetWidth;
	const beforeReset = left >= '  resets '.length ? '  resets ' : '  ';
	const spare = left - beforeReset.length - BEFORE_BAR.length;
	return {
		nameWidth,
		windowWidth,
		beforeReset,
		barWidth: spare >= MIN_BAR ? Math.min(MAX_BAR, spare) : 0,
	};
}

const windowLine = (
	{quota, of, window, reset}: WindowRow,
	{
		nameWidth,
		windowWidth,
		beforeReset,
		barWidth,
	}: ReturnType<typeof windowColumns>,
): CapacityLine => {
	const level = levelOf(quota);
	const tone = level === 'free' ? 'plain' : level;
	return [
		{
			text: `  ${nameWidth > 0 ? `${of.padEnd(nameWidth)} ` : ''}${window.padStart(windowWidth)}`,
			tone: 'plain',
		},
		...(barWidth > 0
			? [{text: BEFORE_BAR + barOf(quota, barWidth), tone} as const]
			: []),
		{text: formatShare(quota.used).padStart(5), tone},
		{text: reset && beforeReset + reset, tone: 'dim'},
	];
};

/** Never empty for some use, nor full before the window is used up. */
function barOf({used}: Quota, cells: number): string {
	const filled =
		used >= 1
			? cells
			: used <= 0
				? 0
				: Math.min(cells - 1, Math.max(1, Math.round(used * cells)));
	return '█'.repeat(filled) + '░'.repeat(cells - filled);
}

function limitText(
	{models}: AccountGroup,
	{lifts, cause}: Limit,
	now: number,
): string {
	const why =
		cause.kind === 'message'
			? oneLine(cause.text)
			: `the ${[windowLabel(cause.windowMinutes), 'window'].filter(Boolean).join(' ')} is used up`;
	const ends = formatLifts(lifts, at => shortReset(at, now));
	return `${models ? `${models.full} ` : ''}limited${lifts.kind === 'at' ? '' : ','} ${ends}: ${why}`;
}

function runLines(
	runs: readonly PlacedRun[],
	{
		width,
		now,
		spaceName,
		home,
	}: Drawn & {spaceName: (key: string) => string; home: string},
): CapacityLine[] {
	const aboutRuns = (accountWidth: number) =>
		table(
			runs.map(({id, account, state, startedAt}) => [
				id,
				clipMiddle(account, accountWidth),
				`${state} ${formatSpan(now - startedAt)}`,
				'',
			]),
		);
	const widest = (texts: string[]) =>
		Math.max(...texts.map(({length}) => length));
	const accountWidth = widest(runs.map(({account}) => account));
	const whole = aboutRuns(accountWidth);
	const tooWide = 2 + widest(whole) - width;
	// The account gives way to how long a run has been going.
	const about =
		tooWide > 0 ? aboutRuns(Math.max(1, accountWidth - tooWide)) : whole;
	const aboutWidth = widest(about);
	const placeOf = ({space, startedIn, cwd}: PlacedRun): CapacityText =>
		space === null
			? {text: collapseHome(startedIn ?? cwd, home), tone: 'dim'}
			: {text: spaceName(space), tone: 'plain'};
	const isOneLine = runs.every(
		run => 2 + aboutWidth + 2 + placeOf(run).text.length <= width,
	);
	return runs.flatMap((run, index) =>
		isOneLine
			? [
					[
						{text: `  ${about[index]!.padEnd(aboutWidth)}  `, tone: 'plain'},
						placeOf(run),
					] as CapacityLine,
				]
			: [
					[{text: `  ${about[index]!}`, tone: 'plain'}] as CapacityLine,
					...wrapped(placeOf(run).text, placeOf(run).tone, {
						indent: 4,
						width,
						isPath: true,
					}),
				],
	);
}

const wrapped = (
	text: string,
	tone: CapacityText['tone'],
	{
		indent,
		width,
		isPath = false,
	}: {
		indent: number;
		width: number;
		/** Broken anywhere, with each space kept. */
		isPath?: boolean;
	},
): CapacityLine[] =>
	wrapAnsi(text, Math.max(1, width - indent), {
		hard: true,
		trim: !isPath,
		wordWrap: !isPath,
	})
		.split('\n')
		.map(line => [{text: ' '.repeat(indent) + line, tone}]);
