// One conversation of a space, recorded under two agent profiles: one of the
// config and the agent of brigade's roster that took its place on the same
// account.

import {latestStarted, type AgentSession} from './agent-sessions.ts';
import type {RosterRecord} from './brigade/roster-profile.ts';

/** `name` and every name whose sessions are of the same conversation. */
export function conversationNames(
	name: string,
	launches: ReadonlyMap<string, RosterRecord>,
): Set<string> {
	const names = new Set([name]);
	const pairs = [...launches].flatMap(([on, {from, sharesAccount}]) =>
		sharesAccount && from !== null ? [[on, from] as const] : [],
	);
	for (let size = 0; size !== names.size; ) {
		size = names.size;
		for (const pair of pairs)
			if (pair.some(member => names.has(member)))
				for (const member of pair) names.add(member);
	}

	return names;
}

/** The session of the agent that started last under any of `names`. */
export function latestSession(
	names: ReadonlySet<string>,
	sessions: ReadonlyMap<string, AgentSession>,
): string | undefined {
	const recorded = [...names].flatMap(name => {
		const session = sessions.get(name);
		return session ? [[name, session] as const] : [];
	});
	const latest =
		latestStarted(recorded.map(([name, {started}]) => [name, started])) ??
		recorded[0]?.[0];
	return latest === undefined ? undefined : sessions.get(latest)?.sessionId;
}
