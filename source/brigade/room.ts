// How much room the agents of brigade's roster have on each account they run on.

import type {AgentClass} from './agent-class.ts';
import {LOW_SHARE} from './limits.ts';
import type {BrigadeAgent, BrigadeRoute} from './port.ts';

export type UnknownRoom =
	| 'off'
	| 'not-installed'
	| 'unreadable'
	/** brigade gives no usage window: it never read one that covers the model, or each has reset since. */
	| 'not-read'
	/** The roster reads a variable that isn't set, so nothing can start on it. */
	| 'unset-var'
	/** brigade gave a state, or an end to a limit, that this build doesn't know. */
	| 'unknown-state'
	/** An agent profile's command is no harness or agent of brigade's, or brigade has no account for its own login. */
	| 'no-match'
	/** No agent of the roster runs the profile's model. */
	| 'no-agent'
	/** The profile's agent runs on several accounts. */
	| 'ambiguous'
	/** The profile names no model, and some have less room than others. */
	| 'no-model'
	/** The profile's env, command or args move it to a login or server brigade can't tell. */
	| 'other-account';

export type Room =
	| {kind: 'free'}
	| {kind: 'low'}
	/** Null when nothing says when it resets. */
	| {kind: 'limited'; until: number | null}
	| {kind: 'unknown'; why: UnknownRoom};

/** An agent of the roster, with its room on each account it runs on. */
export type AgentRooms = {
	agent: string;
	agentClass: AgentClass | null;
	bestFor: string | null;
	/** In the order brigade tries them. */
	routes: RouteRoom[];
};

export type RouteRoom = Pick<
	BrigadeRoute,
	| 'account'
	| 'harness'
	| 'model'
	| 'effort'
	| 'efforts'
	| 'quotas'
	| 'quotasReadAt'
> & {room: Room};

export const agentRooms = (agents: readonly BrigadeAgent[]): AgentRooms[] =>
	agents.map(({name, agentClass, bestFor, routes}) => ({
		agent: name,
		agentClass,
		bestFor,
		routes: routes.map(route => ({
			account: route.account,
			harness: route.harness,
			model: route.model,
			effort: route.effort,
			efforts: route.efforts,
			quotas: route.quotas,
			quotasReadAt: route.quotasReadAt,
			room: roomOf(route),
		})),
	}));

/**
 * The route a session starts on, given an agent's in brigade's order: the
 * first with room, else the first whose room isn't known, else the limited one
 * that resets first. Undefined when the roster reads a variable that isn't set
 * for each of them.
 */
export function preferredRoute<Route extends {room: Room}>(
	routes: readonly Route[],
): Route | undefined {
	const [firstBack] = routes
		.flatMap(route =>
			route.room.kind === 'limited'
				? [{route, until: route.room.until ?? Number.POSITIVE_INFINITY}]
				: [],
		)
		.sort((a, b) => a.until - b.until);
	return (
		routes.find(({room}) => room.kind === 'free' || room.kind === 'low') ??
		routes.find(
			({room}) => room.kind === 'unknown' && room.why !== 'unset-var',
		) ??
		firstBack?.route
	);
}

/** An account with all of brigade's runs taken still has room: a space isn't one of them. */
export function roomOf({state, quotas, serving}: BrigadeRoute): Room {
	if (state.kind === 'unset-var') return {kind: 'unknown', why: 'unset-var'};
	if (state.kind === 'unknown') return {kind: 'unknown', why: 'unknown-state'};
	if (state.kind === 'held') {
		const {lifts} = state.limit;
		if (lifts.kind === 'unknown')
			return {kind: 'unknown', why: 'unknown-state'};
		return {kind: 'limited', until: lifts.kind === 'at' ? lifts.at : null};
	}

	if (quotas.some(({used}) => used >= LOW_SHARE)) return {kind: 'low'};
	// A local server has no quotas: one serving a model can take a session.
	if (quotas.length > 0 || serving.length > 0) return {kind: 'free'};
	return {kind: 'unknown', why: 'not-read'};
}
