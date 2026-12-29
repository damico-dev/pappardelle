// The rail's rows on what each account of brigade has left.

import {
	accountGroups,
	backAt,
	levelOf,
	type AccountGroup,
	type Level,
} from './account-groups.ts';
import type {Capacity} from './capacity-feed.ts';
import {formatShare, formatSpan, shortReset, windowLabel} from './format.ts';
import {OLD_READING_MS} from './limits.ts';
import type {BrigadeAccount} from './port.ts';

export type Tone = 'plain' | 'name' | 'dim' | Exclude<Level, 'free'>;
export type CapacityText = {text: string; tone: Tone};

export type CapacityRail = {
	/** Each fits the width it was made for, unless not even one window does. */
	rows: CapacityText[][];
	/** `3h old`, when a reading is. */
	age: string | undefined;
};

/** Where the rail is wide enough to set the windows apart by two spaces. */
const ROOMY_WIDTH = 28;

/** Null when there is nothing to show: brigade is off, or has not been read yet. */
export function capacityRail(
	capacity: Capacity,
	width: number,
	now: number,
): CapacityRail | null {
	if (capacity.kind === 'off') return null;
	const {accounts, problems} = capacity;
	if (accounts === null)
		return problems.accounts === undefined
			? null
			: {
					rows: [[{text: "can't be read", tone: 'dim'}]],
					age: undefined,
				};
	const shown = accounts
		.map(account => ({account, groups: accountGroups(account)}))
		.filter(({groups}) => groups.length > 0);
	if (shown.length === 0) return null;
	const nameWidth = Math.min(
		Math.max(...shown.map(({account}) => account.name.length)),
		Math.max(6, Math.floor(width * 0.4)),
	);
	const gap = width >= ROOMY_WIDTH ? '  ' : ' ';
	const oldest = Math.min(
		...shown.map(({account}) => account.quotasReadAt ?? now),
	);
	return {
		rows: shown.map(({account, groups}) => [
			{
				text: clipMiddle(account.name, nameWidth).padEnd(nameWidth) + gap,
				tone: isOld(account, now) ? 'dim' : 'name',
			},
			...windowTexts(groups, {
				width: width - nameWidth - gap.length,
				gap,
				isOld: isOld(account, now),
				now,
			}),
		]),
		age:
			now - oldest >= OLD_READING_MS
				? `${formatSpan(now - oldest)} old`
				: undefined,
	};
}

const isOld = ({quotasReadAt}: BrigadeAccount, now: number): boolean =>
	quotasReadAt !== null && now - quotasReadAt >= OLD_READING_MS;

/** One window of an account, or a limit in place of its group's windows. */
type Cell = {
	group: AccountGroup;
	/** The window's name, dim before what is left of it. */
	window: string;
	text: string;
	level: Level;
	used: number;
};

function windowTexts(
	groups: readonly AccountGroup[],
	{
		width,
		gap,
		isOld,
		now,
	}: {width: number; gap: string; isOld: boolean; now: number},
): CapacityText[] {
	const [first] = groups;
	const isLimited = first!.models === null && first!.limits.length > 0;
	// Nothing on the account runs, so what the models have left says nothing.
	const shown = isLimited ? [first!] : groups;
	const draw = (cells: readonly Cell[], namesFirst: boolean, more: number) =>
		cellTexts(cells, {gap, isOld, more, unnamed: namesFirst ? null : first!});
	const fits = (texts: readonly CapacityText[]) =>
		texts.reduce((sum, {text}) => sum + text.length, 0) <= width;

	for (const hasTime of [true, false]) {
		const cells = shown.flatMap(group => cellsOf(group, {hasTime, now}));
		for (let count = cells.length; count > 0; count--) {
			const kept = mostUsed(cells, count);
			const more = cells.length - count;
			const named = draw(kept, true, more);
			if (fits(named)) return named;
			// The first group can go without its name while its windows are its own.
			const isFirstOnly =
				first!.models !== null &&
				kept.every(({group, level}) => group === first && level !== 'limited');
			const unnamed = draw(kept, false, more);
			if (more > 0 && isFirstOnly && fits(unnamed)) return unnamed;
			if (count > 1) continue;
			// That a window is hidden matters more than which one is shown.
			const windowless = draw([{...kept[0]!, window: ''}], true, more);
			if (fits(windowless)) return windowless;
			const alone = draw(kept, true, 0);
			if (fits(alone)) return alone;
		}
	}

	const [least] = mostUsed(
		shown.flatMap(group => cellsOf(group, {hasTime: false, now})),
		1,
	);
	// Cut short, a share would read as another one, and a limit as none.
	const {group, text} = least!;
	const isUnnamed = group === first && least!.level !== 'limited';
	const nameWidth = width - text.length - 1;
	return draw(
		[
			{
				...least!,
				window: '',
				group: {
					...group,
					models:
						group.models && nameWidth > 1
							? {
									...group.models,
									short: clipEnd(group.models.short, nameWidth),
								}
							: null,
				},
			},
		],
		!isUnnamed,
		0,
	);
}

const clipEnd = (text: string, width: number): string =>
	text.length <= width ? text : `${text.slice(0, width - 1)}…`;

/** Two accounts of one harness often differ only at the end. */
function clipMiddle(text: string, width: number): string {
	if (text.length <= width) return text;
	const end = Math.floor((width - 1) / 2);
	return `${text.slice(0, width - 1 - end)}…${text.slice(text.length - end)}`;
}

function cellsOf(
	group: AccountGroup,
	{hasTime, now}: {hasTime: boolean; now: number},
): Cell[] {
	if (group.limits.length > 0) {
		const at = backAt(group.limits);
		return [
			{
				group,
				window: '',
				text:
					at === null || !hasTime ? 'limited' : `back ${shortReset(at, now)}`,
				level: 'limited',
				used: Number.POSITIVE_INFINITY,
			},
		];
	}

	return group.quotas.map(quota => ({
		group,
		window:
			windowLabel(quota.windowMinutes) ??
			(group.models === null ? quota.name.toLowerCase() : ''),
		text: formatShare(quota.used),
		level: levelOf(quota),
		used: quota.used,
	}));
}

/** The `count` cells with the least left, in the order they had. */
function mostUsed(cells: readonly Cell[], count: number): Cell[] {
	const kept = new Set(
		cells.toSorted((a, b) => b.used - a.used).slice(0, count),
	);
	return cells.filter(cell => kept.has(cell));
}

function cellTexts(
	cells: readonly Cell[],
	{
		gap,
		isOld,
		more,
		unnamed,
	}: {
		gap: string;
		isOld: boolean;
		/** How many were left out. */
		more: number;
		unnamed: AccountGroup | null;
	},
): CapacityText[] {
	const texts = cells.flatMap((cell, index): CapacityText[] => {
		const {group, window, text, level} = cell;
		const isNamed =
			group.models !== null &&
			group !== unnamed &&
			cells[index - 1]?.group !== group;
		// A limit is brigade's own, and as current as its files.
		const tone =
			level === 'free'
				? isOld
					? 'dim'
					: 'plain'
				: isOld && group.limits.length === 0
					? 'dim'
					: level;
		const before = [isNamed ? group.models!.short : '', window]
			.filter(Boolean)
			.map(word => `${word} `)
			.join('');
		return [
			{text: (index > 0 ? gap : '') + before, tone: 'dim'},
			{text, tone},
		];
	});
	return [
		...texts,
		...(more > 0 ? [{text: `${gap}+${more}`, tone: 'dim' as const}] : []),
	].filter(({text}) => text !== '');
}
