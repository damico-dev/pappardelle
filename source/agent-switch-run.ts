// Carrying out an agent switch: read the old agent, end it, start the new one
// with the handoff, and wait until it has taken the handoff up. Whatever fails
// on the way, the old agent comes back, unless the new one has done work.

import {
	judgeTakeUp,
	startAttempts,
	stintsOf,
	TAKE_UP_TIMES,
	type AgentSwitch,
	type AgentSwitchDao,
	type StartAttempt,
	type Stint,
	type SwitchOutcome,
	type TakeUpSeen,
	type TakeUpTimes,
} from './agent-switch.ts';
import {isEndedAgentState, type AgentStateRead} from './agent-state.ts';
import type {EnsureOutcome, KillOutcome} from './backend-port.ts';
import type {StoppedAt} from './handoff.ts';

/** What only the running old agent could tell. */
export type OldAgent = {
	stopped: StoppedAt;
	draft: string | null;
	/** Messages its CLI had taken and not given it, known once it ended. */
	queued: string[];
};

/** What starts on which conversation, and the prompt it opens on. */
export type SwitchStart = {
	agentProfile: string;
	conversation: StartAttempt;
	/** `handoff`: it is told to read and accept it. Null opens on no prompt. */
	prompt: {kind: 'handoff'} | {kind: 'text'; text: string} | null;
};

export type SwitchRunDeps = {
	switches: AgentSwitchDao;
	/** Whether the two profiles keep their conversations in one place. */
	sharesHome: boolean;
	now(): Date;
	/** Resolves when something changed, or after `ms`. */
	waitForChange(ms: number): Promise<void>;
	/** False once the space was closed, when nothing may start in it. */
	spaceOpen(): boolean;
	readState(): Promise<AgentStateRead>;
	/** Where the old agent stopped, from its state and its own record. */
	describeOld(read: AgentStateRead): Promise<OldAgent>;
	/** Writes the handoff for an attempt; throws when it can't be written. */
	writeHandoff(
		stints: readonly Stint[],
		old: OldAgent,
		attempt: StartAttempt,
	): Promise<void>;
	/** Ends the agent and all it started, wherever its CLI runs it. */
	endAgent(): Promise<KillOutcome & {queued?: string[]}>;
	start(start: SwitchStart): Promise<EnsureOutcome>;
	/** Puts back the profile and the conversations recorded before the switch. */
	restoreRecords(): Promise<void>;
	/** A mark of the worktree as it is, to tell later whether the agent changed it. */
	markWorktree(): Promise<string>;
	/** Whether the new agent did more than read since `mark`. */
	didWork(mark: string): Promise<boolean>;
	remind(): Promise<void>;
	times?: TakeUpTimes;
	/** How long a space that switches itself has to end its turn. */
	ownTurnMs?: number;
};

const TICK_MS = 2000;
const OWN_TURN_MS = 2 * 60_000;

/** Waits for the end of the turn in which an agent asked for its own switch. */
async function ownTurnEnd(deps: SwitchRunDeps): Promise<AgentStateRead> {
	const deadline = deps.now().getTime() + (deps.ownTurnMs ?? OWN_TURN_MS);
	for (;;) {
		const read = await deps.readState();
		if (
			read.kind !== 'report' ||
			read.report.state !== 'working' ||
			deps.now().getTime() >= deadline
		)
			return read;
		await deps.waitForChange(TICK_MS);
	}
}

type Attempted =
	| {kind: 'taken-up'}
	| {kind: 'left-running'; reason: string}
	| {kind: 'failed'; reason: string};

async function awaitTakeUp(
	id: string,
	deps: SwitchRunDeps,
): Promise<Attempted> {
	const begun = deps.now().getTime();
	let lastLook = begun;
	let state: TakeUpSeen['state'] = null;
	let stateSince = begun;
	let activeMs = 0;
	let ran = false;
	let reminded = false;
	for (;;) {
		const read = await deps.readState();
		const now = deps.now().getTime();
		if (state !== 'permission' && state !== 'question')
			activeMs += now - lastLook;
		lastLook = now;
		const seen = read.kind === 'report' ? read.report.state : null;
		if (seen !== state) {
			state = seen;
			stateSince = now;
		}

		ran ||= state !== null && !isEndedAgentState(state);
		const verdict = judgeTakeUp(
			{
				accepted: Boolean(deps.switches.get(id)?.takeUp),
				state,
				inStateMs: now - stateSince,
				sinceStartMs: now - begun,
				activeMs,
				ran,
				reminded,
			},
			deps.times ?? TAKE_UP_TIMES,
		);
		switch (verdict.kind) {
			case 'taken-up': {
				return verdict;
			}

			case 'given-up': {
				return {kind: 'failed', reason: verdict.reason};
			}

			case 'remind': {
				await deps.remind();
				reminded = true;
				stateSince = deps.now().getTime();
				break;
			}

			case 'wait': {
				await deps.waitForChange(TICK_MS);
			}
		}
	}
}

/** One way of starting the new agent, followed until it took over or failed. */
async function attempt(
	{id, to}: AgentSwitch,
	conversation: StartAttempt,
	write: () => Promise<void>,
	deps: SwitchRunDeps,
): Promise<Attempted> {
	try {
		await deps.switches.update(id, {phase: 'starting'});
		await write();
		await deps.switches.clearReads(id);
	} catch (error) {
		return {
			kind: 'failed',
			reason: `the handoff could not be written (${(error as Error).message})`,
		};
	}

	const start = async () =>
		deps.start({
			agentProfile: to.agentProfile,
			conversation,
			prompt: {kind: 'handoff'},
		});
	let started = await start();
	// Something else started an agent since the old one ended, and it isn't on
	// the handoff.
	if (started.kind === 'running') {
		const ended = await deps.endAgent();
		started = ended.kind === 'killed' ? await start() : started;
	}

	if (started.kind !== 'started')
		return {
			kind: 'failed',
			reason:
				'reason' in started
					? `it could not be started (${started.reason})`
					: 'another agent runs in the space',
		};
	// Taken after the start, which writes the agent's own files in the worktree.
	const mark = await deps.markWorktree();
	await deps.switches.update(id, {phase: 'awaiting'});
	const result = await awaitTakeUp(id, deps);
	if (result.kind !== 'failed') return result;
	if (await deps.didWork(mark))
		return {kind: 'left-running', reason: result.reason};
	const ended = await deps.endAgent();
	return ended.kind === 'killed'
		? result
		: {
				kind: 'left-running',
				reason: `${result.reason}, and it could not be ended`,
			};
}

/** What the old agent has to be told when it comes back, if anything. */
function returnPrompt(
	{to}: AgentSwitch,
	old: OldAgent,
	reason: string,
): SwitchStart['prompt'] {
	const why = `Pappardelle ended your session to move this space to ${to.agentProfile}, and brought it back: ${reason}. The work is yours again.`;
	const left = [
		...(() => {
			switch (old.stopped.kind) {
				case 'question': {
					return ['Your question went with your session: ask it again.'];
				}

				case 'permission': {
					return [
						'The call that waited for permission did not run: make it again.',
					];
				}

				case 'interrupted': {
					return [
						'You were stopped in the middle of your turn. Check what your last command did, then go on.',
					];
				}

				case 'idle':
				case 'usage-limit':
				case 'not-running': {
					return [];
				}
			}
		})(),
		...old.queued.map(message => `You had not read this message:\n${message}`),
	];
	return left.length === 0
		? null
		: {kind: 'text', text: [why, ...left].join('\n\n')};
}

async function goBack(
	row: AgentSwitch,
	old: OldAgent,
	reason: string,
	deps: SwitchRunDeps,
): Promise<SwitchOutcome> {
	await deps.switches.update(row.id, {phase: 'going-back'});
	await deps.restoreRecords();
	if (!deps.spaceOpen()) return {kind: 'stopped', reason};
	// It had ended before the switch, so ended is how it was.
	if (old.stopped.kind === 'not-running')
		return {kind: 'nothing-changed', reason};
	const {agentProfile, sessionId} = row.from;
	if (sessionId === null)
		return {
			kind: 'stopped',
			reason: `${reason}, and ${agentProfile}'s conversation isn't known`,
		};
	const started = await deps.start({
		agentProfile,
		conversation: {kind: 'resume', sessionId, since: row.startedAt},
		prompt: returnPrompt(row, old, reason),
	});
	if (started.kind !== 'started' && started.kind !== 'running')
		return {
			kind: 'stopped',
			reason: `${reason}, and ${agentProfile} could not be started again`,
		};
	const {launchMs} = deps.times ?? TAKE_UP_TIMES;
	const deadline = deps.now().getTime() + launchMs;
	let ran = false;
	for (;;) {
		const read = await deps.readState();
		const up = read.kind === 'report' && !isEndedAgentState(read.report.state);
		// Seen twice, since a resume that fails leaves its shell a moment later.
		if (up && ran) return {kind: 'went-back', reason};
		ran = up;
		if (deps.now().getTime() >= deadline)
			return {
				kind: 'stopped',
				reason: `${reason}, and ${agentProfile} did not come back`,
			};
		await deps.waitForChange(TICK_MS);
	}
}

/** Carries the switch out and records how it went. */
export async function runAgentSwitch(
	id: string,
	deps: SwitchRunDeps,
): Promise<SwitchOutcome> {
	const outcome = await carryOut(id, deps);
	await deps.switches.finish(id, outcome);
	return outcome;
}

async function carryOut(
	id: string,
	deps: SwitchRunDeps,
): Promise<SwitchOutcome> {
	let row = deps.switches.get(id);
	if (!row) return {kind: 'nothing-changed', reason: 'it is not on record'};
	const unchanged = (reason: string): SwitchOutcome => ({
		kind: 'nothing-changed',
		reason,
	});
	const read =
		row.requestedBy === row.key
			? await ownTurnEnd(deps)
			: await deps.readState();
	if (read.kind !== 'report')
		return unchanged(`its terminal can't be reached (${read.reason})`);
	if (
		read.report.state === 'working' &&
		!row.interrupt &&
		row.requestedBy !== row.key
	)
		return unchanged('it is in the middle of a turn');
	let old = await deps.describeOld(read);
	const history = deps.switches.list(row.key).filter(past => past.id !== id);
	const plan = () => {
		const stints = stintsOf(history, row!);
		return {stints, attempts: startAttempts(stints, row!.to, deps.sharesHome)};
	};

	// Built once while the old agent still runs, so one that can't be built
	// costs nothing.
	try {
		const {stints, attempts} = plan();
		for (const each of attempts) await deps.writeHandoff(stints, old, each);
	} catch (error) {
		return unchanged(
			`its handoff can't be built (${(error as Error).message})`,
		);
	}

	const ended = await deps.endAgent();
	if (ended.kind !== 'killed') {
		const reason = `${row.from.agentProfile} could not be ended (${ended.reason})`;
		const after = await deps.readState();
		return after.kind === 'report' && isEndedAgentState(after.report.state)
			? goBack(row, old, reason, deps)
			: unchanged(reason);
	}

	old = {...old, queued: [...old.queued, ...(ended.queued ?? [])]};
	const endedAt = deps.now().toISOString();
	await deps.switches.update(id, {phase: 'starting', startedAt: endedAt});
	row = {...row, startedAt: endedAt};
	const {stints, attempts} = plan();
	let reason = '';
	for (const each of attempts) {
		if (!deps.spaceOpen())
			return {kind: 'stopped', reason: 'the space was closed'};
		const result = await attempt(
			row,
			each,
			async () => deps.writeHandoff(stints, old, each),
			deps,
		);
		if (result.kind !== 'failed') return result;
		({reason} = result);
	}

	return goBack(row, old, reason, deps);
}
