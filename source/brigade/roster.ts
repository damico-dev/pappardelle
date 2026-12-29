// The part of brigade's roster that decides which names a config may launch.

import type {AgentClass} from './agent-class.ts';
import type {BrigadeAgent} from './port.ts';

/** The harnesses Pappardelle can run a space on through `brigade open`. */
export const ROSTER_HARNESSES = ['claude', 'codex', 'agy'] as const;

export type RosterHarness = (typeof ROSTER_HARNESSES)[number];

/** An account a roster agent runs on, less what changes as it is used. */
export type RosterRoute = {
	account: string;
	harness: RosterHarness;
	model: string;
	/** The effort it runs at unless told otherwise; null for the harness's default. */
	effort: string | null;
	efforts: string[];
	builtIn: boolean;
};

export type RosterAgent = {
	name: string;
	agentClass: AgentClass | null;
	bestFor: string | null;
	/** In the order brigade tries them. */
	routes: RosterRoute[];
};

/** What a config has of brigade's roster. */
export type KeptRoster =
	/** `brigade.enabled` is off. */
	| {kind: 'off'}
	/** brigade was never read. */
	| {kind: 'none'}
	/** This brigade is too old to start a session for Pappardelle. */
	| {kind: 'no-open'}
	| {kind: 'kept'; agents: RosterAgent[]};

const isRosterHarness = (harness: string): harness is RosterHarness =>
	(ROSTER_HARNESSES as readonly string[]).includes(harness);

/** The agents a space can run on, without those that only run on another harness. */
export const rosterOf = (agents: readonly BrigadeAgent[]): RosterAgent[] =>
	agents.flatMap(({name, agentClass, bestFor, routes}) => {
		const kept = routes.flatMap(
			({account, harness, model, effort, efforts, builtIn}): RosterRoute[] =>
				isRosterHarness(harness)
					? [{account, harness, model, effort, efforts, builtIn}]
					: [],
		);
		return kept.length > 0 ? [{name, agentClass, bestFor, routes: kept}] : [];
	});
