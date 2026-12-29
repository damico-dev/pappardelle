// The name a config or a picker gives an agent of brigade's roster: `opus` at
// its default effort, or `opus:high`.

import type {RosterAgent, RosterRoute} from './roster.ts';

export type RosterName = {agent: string; effort: string | null};

export const rosterName = ({agent, effort}: RosterName): string =>
	effort === null ? agent : `${agent}:${effort}`;

const ROSTER_NAME = /^([\w.-]+)(?::([\w-]+))?$/;

export function parseRosterName(name: string): RosterName | undefined {
	const [, agent, effort = null] = ROSTER_NAME.exec(name) ?? [];
	return agent === undefined ? undefined : {agent, effort};
}

/** The efforts an agent takes on any of its accounts. */
export const effortsOf = ({
	routes,
}: {
	routes: ReadonlyArray<Pick<RosterRoute, 'efforts'>>;
}): string[] => [...new Set(routes.flatMap(({efforts}) => efforts))];

/** Why `name` is no agent of the roster, or undefined when it is one. Before a first read any well-formed name may be. */
export function rosterNameProblem(
	name: string,
	agents: readonly RosterAgent[] | null,
): string | undefined {
	const parsed = parseRosterName(name);
	if (agents === null)
		return parsed ? undefined : 'no roster agent can have that name';
	const names = agents.map(agent => agent.name).join(', ');
	const agent = agents.find(agent => agent.name === parsed?.agent);
	if (!parsed || !agent)
		return `brigade's roster has no such agent. Its agents: ${names}`;
	if (parsed.effort === null) return undefined;
	const efforts = effortsOf(agent);
	return efforts.includes(parsed.effort)
		? undefined
		: `${agent.name} takes no effort "${parsed.effort}". Its efforts: ${efforts.join(', ')}`;
}
