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
} from './agent-switch.ts';
import {draftIn} from './agent-screen.ts';
import {isEndedAgentState, type AgentStateRead} from './agent-state.ts';
import type {EnsureOutcome, KillOutcome} from './backend-port.ts';
import type {StoppedAt} from './handoff.ts';
import {unwrapped} from './pending-prompt.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import {formatPrompt} from './supervise-format.ts';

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
	describeOld(read: AgentStateRead): OldAgent;
	/** `read` with its usage limit settled, which can take a minute. */
	withLimit(read: AgentStateRead): Promise<AgentStateRead>;
	/** Writes the handoff for an attempt; throws when it can't be written. */
	writeHandoff(
		stints: readonly Stint[],
		old: OldAgent,
		attempt: StartAttempt,
	): Promise<void>;
	/**
	 * Ends the agent and all it started, wherever its CLI runs it. `queued`:
	 * the messages it took out of the CLI's queue, also when it then failed.
	 */
	endAgent(): Promise<KillOutcome & {queued?: string[]}>;
	start(start: SwitchStart): Promise<EnsureOutcome>;
	/** Puts back the profile and the conversations recorded before the switch. */
	restoreRecords(): Promise<void>;
	/** A mark of the worktree as it is, to tell later whether the agent changed it. */
	markWorktree(): Promise<string>;
	/** Whether the new agent did more than read since `mark`. */
	didWork(mark: string): Promise<boolean>;
	/** Whether an `after_limit` job waits for the old agent's limit to reset. */
	goesOnAfterLimit(): boolean;
	remind(): Promise<void>;
	/** Drops what was kept for the old agent only. */
	takenUp(): Promise<void>;
};

const TICK_MS = 2000;
/** How long a space that switches itself has to end its turn. */
const OWN_TURN_MS = 2 * 60_000;

/** Waits for the end of the turn in which an agent asked for its own switch. */
async function ownTurnEnd(deps: SwitchRunDeps): Promise<AgentStateRead> {
	const deadline = deps.now().getTime() + OWN_TURN_MS;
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

const stateIn = (read: AgentStateRead) =>
	read.kind === 'report' ? read.report.state : null;

/** What an agent waits for a person's answer to, or null. */
function askedIn(read: AgentStateRead): string | null {
	if (read.kind !== 'report') return null;
	const {state, prompt} = read.report;
	if (state !== 'permission' && state !== 'question') return null;
	return state + (prompt ? unwrapped(formatPrompt(prompt).join('')) : '');
}

/** Whether the agent stands at a prompt that `before` didn't show. */
const asksAnew = (before: AgentStateRead, now: AgentStateRead): boolean => {
	const asked = askedIn(now);
	return asked !== null && asked !== askedIn(before);
};

type Attempted =
	| {kind: 'taken-up'}
	| {kind: 'left-running'; reason: string}
	/** It had done work, and then it ended. */
	| {kind: 'stopped'; reason: string}
	/** `ran`: it was up, so whoever opened the space was told it has an agent. */
	| {kind: 'failed'; reason: string; ran: boolean};

async function awaitTakeUp(
	id: string,
	deps: SwitchRunDeps,
): Promise<{kind: 'taken-up'} | {kind: 'given-up'; reason: string}> {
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
		const verdict = judgeTakeUp({
			accepted: Boolean(deps.switches.get(id)?.takeUp),
			state,
			inStateMs: now - stateSince,
			sinceStartMs: now - begun,
			activeMs,
			ran,
			reminded,
		});
		switch (verdict.kind) {
			case 'taken-up':
			case 'given-up': {
				return verdict;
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
	const failed = (reason: string) =>
		({kind: 'failed', reason, ran: false}) as const;
	try {
		await deps.switches.update(id, {phase: 'starting'});
		await write();
		await deps.switches.clearReads(id);
	} catch (error) {
		return failed(
			`the handoff could not be written (${(error as Error).message})`,
		);
	}

	if (!deps.spaceOpen()) return failed('the space was closed');
	const start = async () =>
		deps.start({
			agentProfile: to.agentProfile,
			conversation,
			prompt: {kind: 'handoff'},
		});
	let started;
	try {
		started = await start();
		// Something else started an agent since the old one ended, and it isn't
		// on the handoff.
		if (started.kind === 'running') {
			const ended = await deps.endAgent();
			started = ended.kind === 'killed' ? await start() : started;
		}
	} catch (error) {
		return failed(`it could not be started (${(error as Error).message})`);
	}

	if (started.kind !== 'started')
		return failed(
			'reason' in started
				? `it could not be started (${started.reason})`
				: 'another agent runs in the space',
		);
	// Closed while it started, so the close did not find it.
	if (!deps.spaceOpen()) {
		await deps.endAgent();
		return failed('the space was closed');
	}

	// Taken after the start, which writes the agent's own files in the worktree.
	const mark = await deps.markWorktree();
	await deps.switches.update(id, {phase: 'awaiting'});
	const result = await awaitTakeUp(id, deps);
	if (result.kind === 'taken-up') return result;
	if (await deps.didWork(mark)) {
		const read = await deps.readState();
		return read.kind === 'report' && isEndedAgentState(read.report.state)
			? {
					kind: 'stopped',
					reason: `${result.reason}, after it had done work. Opening the space resumes it`,
				}
			: {kind: 'left-running', reason: result.reason};
	}

	if (!(await deps.switches.giveUp(id))) return {kind: 'taken-up'};
	const ended = await deps.endAgent();
	return ended.kind === 'killed'
		? {kind: 'failed', reason: result.reason, ran: true}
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
	const why = `${FROM_PAPPARDELLE} Pappardelle ended your session to switch this space to ${to.agentProfile}, and brought it back: ${reason}. The work is yours again.`;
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
				case 'failed':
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
	{reason, ran}: {reason: string; ran: boolean},
	deps: SwitchRunDeps,
): Promise<SwitchOutcome> {
	await deps.switches.update(row.id, {phase: 'going-back'});
	await deps.restoreRecords();
	if (!deps.spaceOpen()) return {kind: 'stopped', reason};
	// It had ended before the switch, so ended is how it was. A space that was
	// opened for the new agent is open now, and gets the old one instead.
	if (old.stopped.kind === 'not-running' && !(row.reopen && ran))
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
	// The wait a CLI keeps for its limit ended with its old session.
	const atLimit =
		old.stopped.kind === 'usage-limit' && !deps.goesOnAfterLimit()
			? {resetsAt: old.stopped.resetsAt?.toISOString() ?? null}
			: null;
	const deadline = deps.now().getTime() + TAKE_UP_TIMES.launchMs;
	let upSince: number | null = null;
	for (;;) {
		// A close while it started did not find it.
		if (!deps.spaceOpen()) {
			const ended = await deps.endAgent();
			return {
				kind: 'stopped',
				reason:
					ended.kind === 'killed'
						? 'the space was closed'
						: `the space was closed, but ${agentProfile} could not be ended (${ended.reason})`,
			};
		}

		const read = await deps.readState();
		const now = deps.now().getTime();
		if (read.kind === 'report' && !isEndedAgentState(read.report.state)) {
			upSince ??= now;
			// A resume that fails leaves its shell a moment later.
			if (now - upSince >= TICK_MS)
				return {
					kind: 'went-back',
					reason,
					...(atLimit && {atLimit}),
					...(old.draft !== null && {unsent: old.draft}),
				};
		} else upSince = null;

		if (now >= deadline)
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
	if (outcome.kind === 'taken-up') await deps.takenUp();
	await deps.switches.finish(id, outcome);
	return outcome;
}

async function carryOut(
	id: string,
	deps: SwitchRunDeps,
): Promise<SwitchOutcome> {
	let row = deps.switches.get(id);
	if (!row) return {kind: 'nothing-changed', reason: 'it is not on record'};
	// The process before this one died, and the new agent took the handoff up.
	if (row.takeUp) return {kind: 'taken-up'};
	const unchanged = (reason: string): SwitchOutcome => ({
		kind: 'nothing-changed',
		reason,
	});
	const own = row.requestedBy === row.key;
	const mayInterrupt = row.interrupt || own;
	const first = own ? await ownTurnEnd(deps) : await deps.readState();
	const refusal = (read: AgentStateRead) => {
		if (read.kind !== 'report')
			return `its terminal can't be reached (${read.reason})`;
		if (mayInterrupt) return null;
		if (read.report.state === 'working') return 'it is in the middle of a turn';
		return asksAnew(first, read)
			? 'it has gone on since, and stopped at a prompt'
			: null;
	};

	let refused = refusal(first);
	if (refused !== null) return unchanged(refused);
	let old = deps.describeOld(first);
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

	// Building it takes a while, in which someone may have given it work.
	const built = await deps.readState();
	refused = refusal(built);
	if (refused !== null) return unchanged(refused);
	const settled = await deps.withLimit(built);
	// So does asking when its limit resets.
	const last = await deps.readState();
	refused = refusal(last);
	if (refused !== null) return unchanged(refused);
	old = {
		...deps.describeOld(stateIn(last) === stateIn(built) ? settled : last),
		draft: last.kind === 'report' ? draftIn(last.report) : null,
	};
	const ended = await deps.endAgent();
	old = {...old, queued: [...old.queued, ...(ended.queued ?? [])]};
	if (ended.kind !== 'killed') {
		const reason = `${row.from.agentProfile} could not be ended (${ended.reason})`;
		const after = await deps.readState();
		return after.kind === 'report' && isEndedAgentState(after.report.state)
			? goBack(row, old, {reason, ran: false}, deps)
			: unchanged(reason);
	}

	const endedAt = deps.now().toISOString();
	await deps.switches.update(id, {phase: 'starting', startedAt: endedAt});
	row = {...row, startedAt: endedAt};
	let failure = {reason: '', ran: false};
	try {
		const {stints, attempts} = plan();
		for (const each of attempts) {
			// It opens again on the old agent, whose records going back restores.
			if (!deps.spaceOpen()) {
				failure = {...failure, reason: 'the space was closed'};
				break;
			}

			const result = await attempt(
				row,
				each,
				async () => deps.writeHandoff(stints, old, each),
				deps,
			);
			if (result.kind !== 'failed') return result;
			failure = {reason: result.reason, ran: failure.ran || result.ran};
		}
	} catch (error) {
		await deps.endAgent();
		failure = {...failure, reason: (error as Error).message};
	}

	return goBack(row, old, failure, deps);
}
