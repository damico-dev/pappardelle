// An agent switch: ending a space's agent and starting it on another agent
// profile in the same worktree and branch. The rules are here; the steps are in
// agent-switch-run.ts, and what the new agent reads is in handoff.ts.

import type {AgentState} from './agent-state.ts';
import type {HandoffCli} from './handoff.ts';
import {
	isAgyCommand,
	isClaudeAgentProfile,
	isCodexCommand,
} from './config-launch-flags.ts';
import type {ResolvedAgentProfile} from './config.ts';

/** What the new agent recorded once it had read the handoff. */
export type TakeUp = {task: string; nextStep: string; decisions: string[]};

export type SwitchOutcome =
	| {kind: 'taken-up'}
	/** The old agent was not ended, or was never running. */
	| {kind: 'nothing-changed'; reason: string}
	/** The new agent did not take the handoff up, and the old one runs again. */
	| {
			kind: 'went-back';
			reason: string;
			/** It had stopped at its usage limit, and nothing sends it on when that resets. */
			atLimit?: {resetsAt: string | null};
			/** What was in its input box, which its new session starts without. */
			unsent?: string;
	  }
	/** It did not take the handoff up, but it had done work, so it still runs. */
	| {kind: 'left-running'; reason: string}
	/** Neither agent runs. */
	| {kind: 'stopped'; reason: string};

export type SwitchPhase =
	/** The old agent is read and ended, or a new one that was given up on is. */
	| 'ending'
	/** The old agent has ended, and the new one is being started. */
	| 'starting'
	/** The new agent runs and has not taken the handoff up yet. */
	| 'awaiting'
	| 'going-back';

export type AgentSwitch = {
	id: string;
	key: string;
	from: {
		agentProfile: string;
		cli: HandoffCli;
		/** The conversation it left, or null when its hook recorded none. */
		sessionId: string | null;
	};
	to: {
		agentProfile: string;
		cli: HandoffCli;
		/** What it was asked for by and the account chosen, when brigade starts it. */
		roster?: {name: string; account: string | null};
	};
	/** The space that asked for it, or null for the chef. */
	requestedBy: string | null;
	note: string | null;
	/** Whether the old agent may be ended in the middle of a turn. */
	interrupt: boolean;
	/** Whether it opens a closed space, so no agent ran before it. */
	reopen: boolean;
	/** When it was asked for, then when the old agent's part of the work ended. */
	startedAt: string;
	/** The process that carries it out, or null until it runs. */
	runner: {pid: number; started: string} | null;
	phase: SwitchPhase;
	outcome: SwitchOutcome | null;
	takeUp: TakeUp | null;
};

export type SwitchBegin = {kind: 'begun'} | {kind: 'under-way'; id: string};

export interface AgentSwitchDao {
	/**
	 * Records a new switch, unless one of the space is under way. One whose
	 * runner died counts as over, and gets its outcome here.
	 */
	begin(request: AgentSwitch): Promise<SwitchBegin>;
	get(id: string): AgentSwitch | null;
	/** The space's switch that is under way: its runner lives, or is starting. */
	underWay(key: string): Promise<AgentSwitch | null>;
	/** The space's switch whose runner died before it was over. */
	cutOff(key: string): Promise<AgentSwitch | null>;
	/** Every switch of the space, oldest first. */
	list(key: string): AgentSwitch[];
	update(
		id: string,
		patch: Partial<Pick<AgentSwitch, 'phase' | 'runner' | 'startedAt'>>,
	): Promise<void>;
	/** Records how the switch ended, once: a later call changes nothing. */
	finish(id: string, outcome: SwitchOutcome): Promise<void>;
	/** Calls back with a space's key when a switch started an agent in it, or ended. */
	watchStarted(listener: (key: string) => void): () => void;
	/** Forgets a space's switches, as its conversations are forgotten. */
	clear(key: string): Promise<void>;
	/** Forgets which pages were read, for the next agent that is given a handoff. */
	clearReads(id: string): Promise<void>;
	recordRead(id: string, part: string, page: number): Promise<void>;
	/** The pages of a part that were read, counted from 1. */
	reads(id: string, part: string): ReadonlySet<number>;
	/** False once the agent was given up on or the switch is over: another may have the handoff by now. */
	accept(id: string, takeUp: TakeUp): Promise<boolean>;
	/** Marks the new agent as given up on, unless it has taken the handoff up. */
	giveUp(id: string): Promise<boolean>;
}

/** The CLI a profile runs, or null for one a handoff can't be made for. */
export function handoffCli(
	profile: Pick<ResolvedAgentProfile, 'command' | 'isClaude'>,
): HandoffCli | null {
	if (
		isClaudeAgentProfile({
			command: profile.command,
			is_claude: profile.isClaude,
		})
	)
		return 'claude';
	if (isCodexCommand(profile.command)) return 'codex';
	return isAgyCommand(profile.command) ? 'agy' : null;
}

/** Whether the space's work went on with the switch's new agent. */
export function changedAgent({outcome, phase}: AgentSwitch): boolean {
	switch (outcome?.kind) {
		case 'taken-up':
		case 'left-running': {
			return true;
		}

		// Cut off once the new agent ran: that is the one a relaunch starts.
		case 'stopped': {
			return phase === 'awaiting';
		}

		case 'nothing-changed':
		case 'went-back':
		case undefined: {
			return false;
		}
	}
}

/** One agent's stretch of the space's work. */
export type Stint = {
	from: AgentSwitch['from'];
	/** Null for the space's first agent. */
	begun: string | null;
	ended: string;
	/** What was added to the switch that ended it. */
	note: string | null;
};

/** Who did the work before `current` takes over, oldest first, its own agent last. */
export function stintsOf(
	switches: readonly AgentSwitch[],
	current: AgentSwitch,
): Stint[] {
	const stints: Stint[] = [];
	let begun: string | null = null;
	for (const past of [
		...switches.filter(past => changedAgent(past)),
		current,
	]) {
		const {from, note} = past;
		stints.push({from, begun, ended: past.startedAt, note});
		begun = past.startedAt;
	}

	return stints;
}

export type StartAttempt =
	/** A copy of the conversation the old agent had, in the same CLI. */
	| {kind: 'copy'; sessionId: string}
	/** The target's own earlier conversation here, given what happened since. */
	| {kind: 'resume'; sessionId: string; since: string}
	| {kind: 'new'};

/**
 * The ways to start the new agent, the one that keeps the most first. Each is
 * tried when the one before it was not taken up. `sharesHome`: both profiles
 * keep their conversations in the same place.
 */
export function startAttempts(
	stints: readonly Stint[],
	to: AgentSwitch['to'],
	sharesHome: boolean,
): StartAttempt[] {
	const {from} = stints.at(-1)!;
	if (from.cli === to.cli && sharesHome && from.sessionId !== null)
		return [{kind: 'copy', sessionId: from.sessionId}, {kind: 'new'}];
	const own = stints.findLast(
		stint =>
			stint.from.agentProfile === to.agentProfile &&
			stint.from.cli === to.cli &&
			stint.from.sessionId !== null,
	);
	return own
		? [
				{kind: 'resume', sessionId: own.from.sessionId!, since: own.ended},
				{kind: 'new'},
			]
		: [{kind: 'new'}];
}

export const TAKE_UP_TIMES = {
	/** How long the new agent has to show up in its terminal. */
	launchMs: 30_000,
	/** Idle for this long, it is reminded once, and then given up on. */
	idleMs: 30_000,
	/** On a screen it can't get past, such as a login, for this long. */
	stuckMs: 90_000,
	/** The longest it may work before it takes the handoff up. */
	workMs: 15 * 60_000,
};

export type TakeUpSeen = {
	accepted: boolean;
	/** Null when the terminal could not be asked. */
	state: AgentState | null;
	/** How long it has been in that state. */
	inStateMs: number;
	sinceStartMs: number;
	/** Time since the start it did not spend waiting for the chef's answer. */
	activeMs: number;
	/** Whether it was seen running since the start. */
	ran: boolean;
	reminded: boolean;
};

export type TakeUpVerdict =
	| {kind: 'taken-up'}
	| {kind: 'wait'}
	| {kind: 'remind'}
	| {kind: 'given-up'; reason: string};

/**
 * What to make of the new agent now. Only its own record says that it took the
 * handoff up; its screen is read to notice that it never will.
 */
export function judgeTakeUp(seen: TakeUpSeen): TakeUpVerdict {
	const givenUp = (reason: string) => ({kind: 'given-up', reason}) as const;
	if (seen.accepted) return {kind: 'taken-up'};
	if (seen.activeMs >= TAKE_UP_TIMES.workMs)
		return givenUp('it did not take the handoff up in time');
	switch (seen.state) {
		case null:
		case 'working': {
			return {kind: 'wait'};
		}

		// The chef's to answer, or the supervisor's.
		case 'permission':
		case 'question': {
			return {kind: 'wait'};
		}

		case 'exited':
		case 'no_session': {
			if (seen.ran) return givenUp('it ended before it took the handoff up');
			return seen.sinceStartMs < TAKE_UP_TIMES.launchMs
				? {kind: 'wait'}
				: givenUp('it did not start');
		}

		case 'idle':
		case 'draft': {
			if (seen.inStateMs < TAKE_UP_TIMES.idleMs) return {kind: 'wait'};
			return seen.reminded
				? givenUp('it stopped without taking the handoff up')
				: {kind: 'remind'};
		}

		case 'auth':
		case 'dialog':
		case 'usage_limit': {
			if (seen.inStateMs < TAKE_UP_TIMES.stuckMs) return {kind: 'wait'};
			return givenUp(
				{
					auth: 'it asks for a login',
					dialog: 'a dialog holds its terminal',
					usage_limit: "its account's usage limit is reached",
				}[seen.state],
			);
		}
	}
}

/** What is known of a switch whose runner died, for whoever waited for it. */
export function describeCutOff({
	key,
	from,
	to,
}: Pick<AgentSwitch, 'key' | 'from' | 'to'>): string {
	return `The switch of ${key} from ${from.agentProfile} to ${to.agentProfile} was cut off: the process that carried it out died. Look at ${key}: if ${to.agentProfile} runs there, it can still take the handoff up. Otherwise switch it again`;
}

/** A switch and how it went, in one line for the chef and the supervisor. */
export function describeOutcome(
	{key, from, to}: Pick<AgentSwitch, 'key' | 'from' | 'to'>,
	outcome: SwitchOutcome,
): string {
	const was = from.agentProfile;
	const now = to.agentProfile;
	switch (outcome.kind) {
		case 'taken-up': {
			return `${now} took the handoff up: ${key} runs on it now, in place of ${was}`;
		}

		case 'nothing-changed': {
			return `${key} was not switched to ${now}: ${outcome.reason}. ${was} is as it was`;
		}

		case 'went-back': {
			return [
				`${key} is back on ${was}: ${now} did not take over, since ${outcome.reason}`,
				...(outcome.atLimit
					? [
							`${was} had stopped at its usage limit, which resets ${outcome.atLimit.resetsAt ?? 'at an unknown time'}. It reads as idle now and no after_limit job is set, so it goes on only when it is told to, or with a job set for a time`,
						]
					: []),
				...(outcome.unsent === undefined
					? []
					: [
							`Its input box held text that was not sent, which is gone from it: ${outcome.unsent}`,
						]),
			].join('. ');
		}

		case 'left-running': {
			return `${key} runs on ${now}, which did not confirm the handoff (${outcome.reason}) but had already done work, so it was left running. Check it, or switch back to ${was}`;
		}

		case 'stopped': {
			return `${key} has no agent running: the switch from ${was} to ${now} stopped, since ${outcome.reason}`;
		}
	}
}
