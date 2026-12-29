// Settles whether an agent is at its usage limit and when that resets, where
// its own screen or record leaves it open: agy is asked for its quota, and
// brigade for the room on the account Claude runs on.

import type {AgyQuotaParseResult, UsageLimit} from './agent-screen.ts';
import {isEndedAgentState, type AgentStateReport} from './agent-state.ts';
import type {Room} from './brigade/room.ts';
import {limitBehind, mayBeLimit} from './claude-limit.ts';

export type AgyQuotaResult =
	| AgyQuotaParseResult
	| {kind: 'error'}
	| {kind: 'not_agy'};

export type LimitLookups = {
	/** On-demand `agy -p /quota` lookup, called only for `state` on a limit notice without reset time, `--after-limit`, or `fire` of an `after_limit` job. */
	readAgyQuota?: (
		key: string,
		report: AgentStateReport,
	) => Promise<AgyQuotaResult>;
	/**
	 * The room on the account a space runs on, as read after `since`. A reading
	 * from before that is refreshed, which can take a minute.
	 */
	accountRoom?: (key: string, since: number) => Promise<Room>;
	now: () => Date;
};

export type LimitAsk = {
	quota?: 'on_notice' | 'always' | 'never';
	room?: boolean;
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
	{quota = 'on_notice', room = quota !== 'never'}: LimitAsk,
	lookups: LimitLookups,
): Promise<AgentStateReport> {
	if (isEndedAgentState(report.state)) return report;
	const {key, failure} = report;
	if (failure && mayBeLimit(failure)) {
		if (!room || !lookups.accountRoom) return report;
		const limit = limitBehind(
			failure,
			await lookups.accountRoom(key, failure.at),
			lookups.now(),
		);
		return limit ? withUsageLimit(report, limit) : withoutUsageLimit(report);
	}

	if (quota === 'never' || !lookups.readAgyQuota) return report;
	const {usageLimit} = report;
	const stalePanel = report.agyDialog === 'quota_panel';
	const open = !usageLimit?.resetAt || stalePanel;
	if (!open || (quota === 'on_notice' && !usageLimit)) return report;
	const result = await lookups.readAgyQuota(key, report);
	if (result.kind === 'limited') return {...report, usageLimit: result.limit};
	return result.kind === 'available' && usageLimit
		? withoutUsageLimit(report)
		: report;
}
