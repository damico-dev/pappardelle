// An account's quotas and limits by the models they cover, which is how the
// rail and the capacity view show them.

import {LOW_SHARE} from './limits.ts';
import type {BrigadeAccount, Limit, Quota} from './port.ts';

/** The part of an account that one set of limits holds for: the whole of it, or a group of models. */
export type AccountGroup = {
	/** Null for every model on the account. */
	models: GroupName | null;
	/** The shortest window first. */
	quotas: Quota[];
	limits: Limit[];
};

export type GroupName = {
	/** `claude` for `Claude and GPT models`, where there is little room. */
	short: string;
	full: string;
};

/** Claude Code names the model in brackets, agy the models up front. */
function groupName(quota: string): GroupName {
	const full = (/\(([^)]+)\)/.exec(quota)?.[1] ?? quota)
		.replace(/\s+models$/i, '')
		.toLowerCase();
	return {full, short: full.split(' ')[0]!};
}

/** The account's own group first, when it has one, then the model groups as brigade lists them. */
export function accountGroups({
	quotas,
	limits,
}: Pick<BrigadeAccount, 'quotas' | 'limits'>): AccountGroup[] {
	const whole: AccountGroup = {models: null, quotas: [], limits: []};
	const groups = new Map<string, AccountGroup>();
	const group = (name: GroupName): AccountGroup => {
		const found = groups.get(name.full) ?? {
			models: name,
			quotas: [],
			limits: [],
		};
		groups.set(name.full, found);
		return found;
	};

	for (const quota of quotas)
		(quota.models ? group(groupName(quota.name)) : whole).quotas.push(quota);

	for (const limit of limits) {
		const into = groupOfLimit(limit, quotas);
		const {limits: known} = into === null ? whole : group(into);
		// A quota used up is a limit on each model it covers.
		if (!known.some(other => sameLimit(other, limit))) known.push(limit);
	}

	return [whole, ...groups.values()]
		.filter(({quotas, limits}) => quotas.length > 0 || limits.length > 0)
		.map(found => ({
			...found,
			quotas: found.quotas.toSorted(
				(a, b) =>
					(a.windowMinutes ?? Number.POSITIVE_INFINITY) -
					(b.windowMinutes ?? Number.POSITIVE_INFINITY),
			),
		}));
}

/** Null for a limit on the whole account. */
function groupOfLimit(
	{model, cause}: Limit,
	quotas: readonly Quota[],
): GroupName | null {
	if (model === null) return null;
	if (cause.kind === 'message') return {short: model, full: model};
	const quota = quotas.find(
		({name, windowMinutes}) =>
			name === cause.name && windowMinutes === cause.windowMinutes,
	);
	// brigade leaves out the quota once its window has reset.
	return quota && !quota.models ? null : groupName(cause.name);
}

const sameLimit = (a: Limit, b: Limit): boolean =>
	Bun.deepEquals({...a, model: null}, {...b, model: null}, true);

/** When the limits of a group are over, or null when one doesn't say. */
export function backAt(limits: readonly Limit[]): number | null {
	const at = limits.map(({lifts}) => (lifts.kind === 'at' ? lifts.at : null));
	return at.includes(null) ? null : Math.max(...(at as number[]));
}

export type Level = 'free' | 'low' | 'limited';

export function levelOf({used}: Quota): Level {
	if (used >= 1) return 'limited';
	return used >= LOW_SHARE ? 'low' : 'free';
}
