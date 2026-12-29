// Settles whether an agent is at its usage limit and when that resets, where
// its own screen or record leaves it open: agy is asked for its quota, and
// brigade for the room on the account Claude runs on.

import type {AgyQuotaParseResult, UsageLimit} from './agent-screen.ts';
import {isEndedAgentState, type AgentStateReport} from './agent-state.ts';
import type {Room} from './brigade/room.ts';
import type {RoomRefresh} from './brigade/stopped-room.ts';
import {limitBehind, mayBeLimit} from './claude-limit.ts';

export type AgyQuotaResult =
	| AgyQuotaParseResult
	| {kind: 'error'}
	| {kind: 'not_agy'};

export type LimitLookups = {
	/** What agy's own `/quota` says, which starts an agy to ask. */
	readAgyQuota?: (
		key: string,
		report: AgentStateReport,
	) => Promise<AgyQuotaResult>;
	/** The room on the account a space runs on, as read after `since`. */
	accountRoom?: (
		key: string,
		since: number,
		refresh: RoomRefresh,
	) => Promise<Room>;
	now: () => Date;
};

/** How far a reader goes to settle a limit. */
export type LimitAsk =
	/** What is at hand, for a loop that reads its spaces every few seconds. */
	| 'at-hand'
	/** The same, while brigade reads the quotas again for a later read. */
	| 'at-hand-and-refresh'
	/** Waits for brigade, and for agy where its notice gives no reset. */
	| 'settled'
	/** Asks an agy that shows no notice too. */
	| 'settled-without-notice';

const REFRESH: Record<LimitAsk, RoomRefresh> = {
	'at-hand': 'none',
	'at-hand-and-refresh': 'behind',
	settled: 'wait',
	'settled-without-notice': 'wait',
};

function withoutUsageLimit(report: AgentStateReport): AgentStateReport {
	const state =
		report.state !== 'usage_limit'
			? report.state
			: report.agyDialog
				? 'dialog'
				: report.status?.status === 'working'
					? 'working'
					: report.composer
						? 'draft'
						: 'idle';
	return {...report, usageLimit: null, state};
}

const withUsageLimit = (
	report: AgentStateReport,
	usageLimit: UsageLimit,
): AgentStateReport => ({
	...report,
	usageLimit,
	state:
		report.state === 'idle' || report.state === 'draft'
			? 'usage_limit'
			: report.state,
});

export async function withLimit(
	report: AgentStateReport,
	ask: LimitAsk,
	lookups: LimitLookups,
): Promise<AgentStateReport> {
	if (isEndedAgentState(report.state)) return report;
	const {key, failure} = report;
	if (failure && mayBeLimit(failure)) {
		if (!lookups.accountRoom) return report;
		const limit = limitBehind(
			failure,
			await lookups.accountRoom(key, failure.at, REFRESH[ask]),
			lookups.now(),
		);
		return limit ? withUsageLimit(report, limit) : withoutUsageLimit(report);
	}

	if (REFRESH[ask] !== 'wait' || !lookups.readAgyQuota) return report;
	const {usageLimit} = report;
	const stalePanel = report.agyDialog === 'quota_panel';
	const open = !usageLimit?.resetAt || stalePanel;
	if (!open || (ask === 'settled' && !usageLimit)) return report;
	const result = await lookups.readAgyQuota(key, report);
	if (result.kind === 'limited') return {...report, usageLimit: result.limit};
	return result.kind === 'available' && usageLimit
		? withoutUsageLimit(report)
		: report;
}
