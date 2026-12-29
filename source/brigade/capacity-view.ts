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
	formatShare,
	formatSpan,
	oneLine,
	shortReset,
	table,
	windowLabel,
} from './format.ts';
import {OLD_READING_MS} from './limits.ts';
import type {BrigadeAccount, Limit, Quota} from './port.ts';

export type CapacityLine = CapacityText[];

type On = Extract<Capacity, {kind: 'on'}>;

/** From here on a window line has room for its group's name when that is the whole account. */
const WIDE = 60;
const MAX_BAR = 20;
const MIN_BAR = 6;

const BLANK: CapacityLine = [];

export function capacityViewLines(
	{accounts, runs, problems, refreshFailures}: On,
	{
		width,
		now,
		spaceName,
	}: {
		width: number;
		now: number;
		/** What the rail calls the space with this key. */
		spaceName: (key: string) => string;
	},
): CapacityLine[] {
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
					...accountLines(account, {width, now}),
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
					: runLines(runs, {width, now, spaceName})),
	];
}

type Drawn = {width: number; now: number};

function accountLines(
	account: BrigadeAccount,
	{width, now}: Drawn,
): CapacityLine[] {
	const groups = accountGroups(account);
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
		...windowLines(groups, {width, now}),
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

function windowLines(
	groups: readonly AccountGroup[],
	{width, now}: Drawn,
): CapacityLine[] {
	const named = groups.flatMap(group =>
		group.quotas.map(quota => ({
			quota,
			group: group.models?.full ?? (width >= WIDE ? 'all models' : ''),
			window: windowLabel(quota.windowMinutes) ?? '',
			resets:
				quota.resetsAt === null
					? ''
					: `  resets ${shortReset(quota.resetsAt, now)}`,
		})),
	);
	const widest = (texts: string[]) =>
		Math.max(0, ...texts.map(({length}) => length));
	const groupWidth = widest(named.map(({group}) => group));
	const windowWidth = widest(named.map(({window}) => window));
	const resetWidth = widest(named.map(({resets}) => resets));
	const indent = groupWidth > 0 ? 2 + groupWidth + 1 : 2;
	const spare = width - indent - windowWidth - ' 100%'.length - resetWidth - 1;
	const bar = spare >= MIN_BAR ? Math.min(MAX_BAR, spare) : 0;
	return named.map(({quota, group, window, resets}) => {
		const level = levelOf(quota);
		const tone = level === 'free' ? 'plain' : level;
		return [
			{
				text: `  ${groupWidth > 0 ? `${group.padEnd(groupWidth)} ` : ''}${window.padStart(windowWidth)}`,
				tone: 'plain',
			},
			...(bar > 0 ? [{text: ' ' + barOf(quota, bar), tone} as const] : []),
			{text: formatShare(quota.used).padStart(5), tone},
			{text: resets, tone: 'dim'},
		];
	});
}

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
	return `${models ? `${models.full} ` : ''}${endText(lifts, now)}: ${why}`;
}

function endText(lifts: Limit['lifts'], now: number): string {
	switch (lifts.kind) {
		case 'at': {
			return `limited until ${shortReset(lifts.at, now)}`;
		}

		case 'retry': {
			return `limited, no reset time, brigade tries again ${shortReset(lifts.at, now)}`;
		}

		case 'probe': {
			return `limited, ${lifts.run} is trying it`;
		}

		case 'unknown': {
			return "limited, with an end Pappardelle doesn't know";
		}
	}
}

function runLines(
	runs: readonly PlacedRun[],
	{width, now, spaceName}: Drawn & {spaceName: (key: string) => string},
): CapacityLine[] {
	const about = table(
		runs.map(({id, account, state, startedAt}) => [
			id,
			account,
			`${state} ${formatSpan(now - startedAt)}`,
			'',
		]),
	);
	const aboutWidth = Math.max(...about.map(({length}) => length));
	const placeOf = ({space, startedIn, cwd}: PlacedRun): CapacityText =>
		space === null
			? {text: startedIn ?? cwd, tone: 'dim'}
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
					[{text: '    ', tone: 'plain'}, placeOf(run)] as CapacityLine,
				],
	);
}

const wrapped = (
	text: string,
	tone: CapacityText['tone'],
	{indent, width}: {indent: number; width: number},
): CapacityLine[] =>
	wrapAnsi(text, Math.max(1, width - indent), {hard: true})
		.split('\n')
		.map(line => [{text: ' '.repeat(indent) + line, tone}]);
