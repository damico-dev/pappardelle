// The usage limit that stopped a space's agent, for what shows every space at
// once: `spaces_list` and the rail. Neither waits for brigade or agy to ask
// for the quotas again, as `withLimit` can.

import type {UsageLimit} from './agent-screen.ts';
import {agentRuns, readAgentScreen} from './agent-state.ts';
import type {AgentFacts, SpaceRef, TerminalRuntime} from './backend-port.ts';
import {openBrigade} from './brigade/cli.ts';
import type {Room} from './brigade/room.ts';
import {stoppedRooms} from './brigade/stopped-room.ts';
import {failureSince, limitBehind, mayBeLimit} from './claude-limit.ts';
import type {ClaudeStatusInfo} from './claude-status.ts';
import {getSpaceAgentProfile} from './config.ts';
import type {ConfigRepository} from './config-repository.ts';
import {resolveSpaceAgentKind, type SpaceStateDao} from './space-state.ts';
import {withTimeout} from './with-timeout.ts';

/** Enough for a notice above the agent's input box. */
const LIMIT_SCREEN_LINES = 40;

/** The limit an agent without a hook, such as Codex, shows on its screen. */
export async function limitOnScreen(
	space: SpaceRef,
	runtime: Pick<TerminalRuntime, 'capture'>,
	now: Date,
): Promise<UsageLimit | null> {
	const read = await readAgentScreen(space, LIMIT_SCREEN_LINES, runtime, now);
	return read.kind === 'screen' ? read.screen.usageLimit : null;
}

export async function spaceLimit(
	{
		hook,
		facts,
		now,
	}: {
		/** What Claude's hook last reported; null for an agent that has none. */
		hook: ClaudeStatusInfo | null;
		facts: AgentFacts | null;
		now: Date;
	},
	{
		readScreen,
		roomSince,
	}: {
		readScreen: () => Promise<UsageLimit | null>;
		/** The room on the space's account after a turn ended; null when nothing tells. */
		roomSince: (at: number) => Promise<Room | null>;
	},
): Promise<UsageLimit | null> {
	if (!facts || !agentRuns(facts)) return null;
	if (!hook) return readScreen();

	const failure = failureSince(hook, facts.startedAtMs);
	if (!failure || !mayBeLimit(failure)) return null;
	return limitBehind(failure, await roomSince(failure.at), now);
}

/** How long a status waits for a look at a screen or at brigade. */
const LOOK_WAIT_MS = 250;
/** An agent may report that its turn ended before it draws why. */
const DRAWN_AFTER_MS = 5000;

/** What was last seen of each space, for while a new look fails or is late. */
class LastSeen<T> {
	private readonly seen = new Map<string, {about: string; value: T}>();

	/** `about` names what was looked at: a sight of another turn tells nothing. */
	get(key: string, about: string): T | null {
		const last = this.seen.get(key);
		return last?.about === about ? last.value : null;
	}

	/** `read` gives null when it could not tell. */
	async look(
		key: string,
		about: string,
		read: () => Promise<T | null>,
	): Promise<T | null> {
		const looked = read().then(value => {
			if (value !== null) this.seen.set(key, {about, value});
		});
		await withTimeout(looked, LOOK_WAIT_MS, undefined);
		return this.get(key, about);
	}
}

export type SpaceLimitReader = (
	key: string,
	hook: ClaudeStatusInfo,
	facts: AgentFacts,
) => Promise<UsageLimit | null>;

/** The limits for the rail, which reads each space again and again. */
export function railLimits({
	repoName,
	runtime,
	spaceState,
	config,
	env = process.env,
	now = () => new Date(),
}: {
	repoName: string;
	runtime: Pick<TerminalRuntime, 'capture'>;
	spaceState: Pick<SpaceStateDao, 'read'>;
	config: Pick<ConfigRepository, 'current'>;
	env?: NodeJS.ProcessEnv;
	now?: () => Date;
}): SpaceLimitReader {
	// Unasked, the rail leaves an agent's terminal at its size.
	const asIs: Pick<TerminalRuntime, 'capture'> = {
		capture: async (space, lines) =>
			runtime.capture(space, lines, {asIs: true}),
	};
	const rooms = stoppedRooms(() => now());
	const seenRooms = new LastSeen<Room>();
	const seenScreens = new LastSeen<{
		limit: UsageLimit | null;
		/** Whether only another report can bring a limit. */
		isSettled: boolean;
	}>();
	const isAhead = ({resetAt}: UsageLimit) =>
		resetAt === null || resetAt > now();

	const readScreen = async (
		key: string,
		{startedAtMs, reported}: AgentFacts,
	) => {
		const about = JSON.stringify([
			startedAtMs,
			reported?.generation,
			reported?.updatedAt,
		]);
		if (seenScreens.get(key, about)?.isSettled) return null;
		const seen = await seenScreens.look(key, about, async () => {
			const at = now();
			// A notice that says only `4:28 PM` means the first one after the turn.
			const drawnAt = reported ? new Date(reported.updatedAt) : at;
			const read = await readAgentScreen(
				{repo: repoName, key},
				LIMIT_SCREEN_LINES,
				asIs,
				drawnAt,
			);
			if (read.kind !== 'screen') return null;
			const limit = read.screen.usageLimit;
			const isDrawn =
				!reported || at.getTime() - reported.updatedAt >= DRAWN_AFTER_MS;
			return {limit, isSettled: isDrawn && !(limit && isAhead(limit))};
		});
		return seen?.limit && isAhead(seen.limit) ? seen.limit : null;
	};

	return async (key, hook, facts) => {
		const snapshot = config.current();
		if (snapshot.roster.kind === 'off') return null;
		const state = spaceState.read(key);
		const {kind} = resolveSpaceAgentKind(key, state, snapshot.config);
		return spaceLimit(
			{hook: kind === 'claude' ? hook : null, facts, now: now()},
			{
				readScreen: async () => readScreen(key, facts),
				async roomSince(since) {
					if (!snapshot.config) return null;
					const profile = getSpaceAgentProfile(snapshot.config, key, state);
					// The capacity box says why brigade can't be read.
					const brigade = openBrigade(snapshot, env, {onUnreadable() {}});
					return seenRooms.look(
						key,
						JSON.stringify([since, profile.name]),
						async () => {
							const room = await rooms({key, since, profile}, brigade, 'none');
							return room.kind === 'unknown' && room.why === 'unreadable'
								? null
								: room;
						},
					);
				},
			},
		);
	};
}
