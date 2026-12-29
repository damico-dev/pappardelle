// The room a space on each agent profile of the config has.

import {
	agentProfileNames,
	getConfigAgentProfile,
	type PappardelleConfig,
} from '../config.ts';
import type {ResolvedAgentProfile} from '../resolved-agent-profile.ts';
import type {
	BrigadeAgent,
	BrigadeOutcome,
	BrigadeRoute,
	CapacityReading,
	Quota,
} from './port.ts';
import {matchProfile, type ProfileMatch} from './profile-match.ts';
import {roomOf, type Room} from './room.ts';
import {effortsOf} from './roster-name.ts';

export type ProfileRoom = {
	profile: string;
	/** The agent of the roster it stands for, and the effort it names. */
	agent: string | null;
	effort: string | null;
	account: string | null;
	room: Room;
	/** The usage windows that cover what it runs. */
	quotas: Quota[];
	quotasReadAt: number | null;
};

export const profileRooms = (
	config: PappardelleConfig,
	outcome: BrigadeOutcome<CapacityReading>,
): ProfileRoom[] =>
	agentProfileNames(config).map(name => ({
		profile: name,
		...profileRoom(getConfigAgentProfile(config, name), outcome),
	}));

export const profileRoom = (
	profile: ResolvedAgentProfile,
	outcome: BrigadeOutcome<CapacityReading>,
): Omit<ProfileRoom, 'profile'> => ({
	agent: null,
	effort: null,
	account: null,
	quotas: [],
	quotasReadAt: null,
	...(outcome.kind === 'read'
		? roomOfMatch(matchOf(profile, outcome.reading.agents))
		: {room: {kind: 'unknown', why: outcome.kind}}),
});

function matchOf(
	profile: ResolvedAgentProfile,
	agents: readonly BrigadeAgent[],
): ProfileMatch<BrigadeRoute> {
	const {roster} = profile;
	if (!roster) return matchProfile(profile, agents);
	const agent = agents.find(({name}) => name === roster.agent.name);
	return agent
		? {
				kind: 'agent',
				agent,
				effort: roster.effort,
				routes: agent.routes.filter(
					({account}) => roster.account === null || account === roster.account,
				),
			}
		: {kind: 'none', why: 'no-agent'};
}

function roomOfMatch(
	match: ProfileMatch<BrigadeRoute>,
): Partial<ProfileRoom> & Pick<ProfileRoom, 'room'> {
	switch (match.kind) {
		case 'none': {
			return {room: {kind: 'unknown', why: match.why}};
		}

		case 'any-agent': {
			const [{account, quotas, quotasReadAt}, ...others] = match.routes as [
				BrigadeRoute,
				...BrigadeRoute[],
			];
			return {
				account,
				room: roomOnAny(match.routes),
				quotas: quotas.filter(({name, windowMinutes}) =>
					others.every(route =>
						route.quotas.some(
							other =>
								other.name === name && other.windowMinutes === windowMinutes,
						),
					),
				),
				quotasReadAt,
			};
		}

		case 'agent': {
			const {effort} = match;
			const harnesses = new Set(match.routes.map(({harness}) => harness));
			const taken = effortsOf({
				routes: match.agent.routes.filter(({harness}) =>
					harnesses.has(harness),
				),
			});
			const stands = {
				agent: match.agent.name,
				effort: effort !== null && taken.includes(effort) ? effort : null,
			};
			const [route, ...others] = match.routes;
			if (!route || others.length > 0)
				return {...stands, room: {kind: 'unknown', why: 'ambiguous'}};
			return {
				...stands,
				account: route.account,
				room: roomOf(route),
				quotas: route.quotas,
				quotasReadAt: route.quotasReadAt,
			};
		}
	}
}

/** Known only where every agent it may be has the same: brigade can't tell which model the harness starts on. */
function roomOnAny(routes: readonly BrigadeRoute[]): Room {
	const rooms = routes.map(route => roomOf(route));
	const [first] = rooms as [Room];
	const why = (room: Room) => (room.kind === 'unknown' ? room.why : undefined);
	if (rooms.some(room => room.kind !== first.kind || why(room) !== why(first)))
		return {kind: 'unknown', why: 'no-model'};
	if (first.kind !== 'limited') return first;
	const ends = rooms.map(room => (room.kind === 'limited' ? room.until : null));
	const known = ends.filter(at => at !== null);
	return {
		kind: 'limited',
		until: known.length === ends.length ? Math.max(...known) : null,
	};
}
