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

/** How long a status waits for brigade's last reading. The next one has it. */
const ROOM_WAIT_MS = 250;
/** An agent may report that its turn ended before it draws why. */
const DRAWN_AFTER_MS = 5000;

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
	const rooms = stoppedRooms(() => now());
	/** The report each space was at when its screen was last seen to show no limit. */
	const clear = new Map<string, string>();
	const readScreen = async (
		key: string,
		{startedAtMs, reported}: AgentFacts,
	) => {
		const {generation, updatedAt = 0} = reported ?? {};
		const report = JSON.stringify([startedAtMs, generation, updatedAt]);
		if (clear.get(key) === report) return null;
		const at = now();
		const limit = await limitOnScreen(
			{repo: repoName, key},
			{
				// Unasked, the rail leaves an agent's terminal at its size.
				capture: async (space, lines) =>
					runtime.capture(space, lines, {asIs: true}),
			},
			at,
		);
		if (!limit && at.getTime() - updatedAt >= DRAWN_AFTER_MS)
			clear.set(key, report);
		return limit;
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
					return withTimeout(
						rooms({key, since, profile}, brigade, 'none'),
						ROOM_WAIT_MS,
						null,
					);
				},
			},
		);
	};
}
