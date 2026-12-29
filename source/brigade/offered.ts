// The agents of brigade's roster a space can be opened on, as the agent
// profile picker and agent_profiles_list offer them.

import type {BrigadeOutcome, CapacityReading} from './port.ts';
import {preferredRoute, roomOf, type Room} from './room.ts';
import {effortsOf} from './roster-name.ts';
import type {RosterAgent} from './roster.ts';

export type OfferedAgent = Pick<
	RosterAgent,
	'name' | 'agentClass' | 'bestFor'
> & {
	/** Its default; null for the harness's own. */
	effort: string | null;
	efforts: string[];
	/** On the account a new space would start on. */
	room: Room;
};

export const offeredAgents = (
	agents: readonly RosterAgent[],
	outcome: BrigadeOutcome<CapacityReading>,
): OfferedAgent[] =>
	agents.map(agent => ({
		name: agent.name,
		agentClass: agent.agentClass,
		bestFor: agent.bestFor,
		effort: agent.routes[0]?.effort ?? null,
		efforts: effortsOf(agent),
		room: roomNow(agent, outcome),
	}));

function roomNow(
	{name, routes}: RosterAgent,
	outcome: BrigadeOutcome<CapacityReading>,
): Room {
	if (outcome.kind !== 'read') return {kind: 'unknown', why: outcome.kind};
	const agent = outcome.reading.agents.find(agent => agent.name === name);
	if (!agent) return {kind: 'unknown', why: 'no-match'};
	const accounts = new Set(routes.map(({account}) => account));
	const route = preferredRoute(
		agent.routes
			.filter(({account}) => accounts.has(account))
			.map(route => ({room: roomOf(route)})),
	);
	return route?.room ?? {kind: 'unknown', why: 'unset-var'};
}
