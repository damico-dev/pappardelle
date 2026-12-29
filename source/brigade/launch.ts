// Starting a space on an agent of brigade's roster: the account it starts on,
// and what it launches on instead when brigade can't be read.

import {getDefaultHomeConfigDir} from '../config.ts';
import type {ConfigRepository, ConfigSnapshot} from '../config-repository.ts';
import type {ResolvedAgentProfile} from '../resolved-agent-profile.ts';
import {openBrigade} from './cli.ts';
import {
	LAUNCH_READ_TIMEOUT_MS,
	LAUNCH_REFRESH_TIMEOUT_MS,
	STALE_AFTER_MS,
} from './limits.ts';
import type {BrigadeOutcome, BrigadeRoute, CapacityReading} from './port.ts';
import {preferredRoute, roomOf, type Room} from './room.ts';
import {
	onAccount,
	routesFor,
	type RosterLaunch,
	type RosterRecord,
} from './roster-profile.ts';
import {
	readRoster,
	rosterOf,
	rosterPath,
	type RosterRead,
	type RosterRoute,
} from './roster.ts';

export type RosterProfile = ResolvedAgentProfile & {roster: RosterLaunch};

/** What a launch asks of brigade. */
export type LaunchBrigade = {
	/** What brigade has now, keeping its roster; and whether it can open a session. */
	read(): Promise<RosterRead>;
	/** The same reading once brigade asked every harness for its quotas. */
	refresh(): Promise<BrigadeOutcome<CapacityReading>>;
	now(): number;
};

/** What is stored of a space's earlier launches and conversations. */
export type StoredConversations = {
	rosterLaunch(agentProfile: string): RosterRecord | undefined;
	/** The latest session under the name, and under those that share its conversation. */
	sessionId(agentProfile: string): string | undefined;
};

export type RosterStart =
	| {
			kind: 'start';
			profile: ResolvedAgentProfile;
			/** What to record of the launch; undefined for one brigade has no part in. */
			record: RosterRecord | undefined;
			sessionId: string | undefined;
			warnings: string[];
	  }
	| {kind: 'failed'; reason: string};

export const launchBrigade = (
	config: Pick<ConfigRepository, 'current'>,
	rosterFile = rosterPath(getDefaultHomeConfigDir()),
	env: NodeJS.ProcessEnv = process.env,
): LaunchBrigade => {
	const brigade = () =>
		openBrigade(config.current(), env, {
			readTimeoutMs: LAUNCH_READ_TIMEOUT_MS,
			refreshTimeoutMs: LAUNCH_REFRESH_TIMEOUT_MS,
		});
	return {
		read: async () => readRoster(brigade(), rosterFile),
		refresh: async () => brigade().capacity({refresh: true}),
		now: () => Date.now(),
	};
};

/** Whether the config turns brigade on and nothing of its roster was kept yet. */
const hasNoRoster = ({config}: ConfigSnapshot): boolean =>
	config?.roster?.agents === null;

/** Reads brigade's roster where none was ever kept, so the first launch has it. */
export async function readFirstRoster(
	config: Pick<ConfigRepository, 'current' | 'refresh'>,
	brigade: Pick<LaunchBrigade, 'read'> = launchBrigade(config),
): Promise<void> {
	if (!hasNoRoster(config.current())) return;
	await brigade.read();
	await config.refresh();
}

/** Has the kept roster read again, in time for the first launch only when there is none. */
export async function readRosterAtStart(
	config: ConfigRepository,
	notice: (message: string) => void,
	brigade: Pick<LaunchBrigade, 'read'> = launchBrigade(config),
): Promise<void> {
	const sayNoOpen = ({roster}: ConfigSnapshot) => {
		if (roster.kind !== 'no-open') return;
		stop();
		notice(
			'The installed brigade has no "open" command, so spaces launch on the agent profiles of the config. Update brigade to use its roster',
		);
	};

	const stop = config.observe(sayNoOpen);
	sayNoOpen(config.current());
	const {roster} = config.current();
	if (roster.kind === 'off') return;
	if (roster.kind === 'none') await readFirstRoster(config, brigade);
	// The watch on the kept roster has the config take what this reads.
	else void brigade.read();
}

type Candidate = {route: RosterRoute; read: BrigadeRoute | undefined};

const isStale = ({read}: Candidate, now: number): boolean =>
	read !== undefined &&
	// An account on its own server has no quotas to read.
	read.serving.length === 0 &&
	(read.quotasReadAt === null || now - read.quotasReadAt > STALE_AFTER_MS);

const roomAt = ({read}: Candidate): Room =>
	read ? roomOf(read) : {kind: 'unknown', why: 'unreadable'};

const chooseAccount = (candidates: readonly Candidate[]): string | null =>
	preferredRoute(
		candidates.map(candidate => ({
			account: candidate.route.account,
			room: roomAt(candidate),
		})),
	)?.account ?? null;

/** The launch with the agent's routes as brigade has them now. */
function withRoutesOf(
	launch: RosterLaunch,
	outcome: BrigadeOutcome<CapacityReading>,
): RosterLaunch {
	if (outcome.kind !== 'read') return launch;
	const now = rosterOf(outcome.reading.agents).find(
		({name}) => name === launch.agent.name,
	);
	if (!now) return launch;
	// One in place of an agent profile stays on the harness it had.
	const harnesses = new Set(launch.agent.routes.map(({harness}) => harness));
	const routes = launch.from
		? now.routes.filter(({harness}) => harnesses.has(harness))
		: now.routes;
	return routes.length > 0 ? {...launch, agent: {...now, routes}} : launch;
}

/**
 * The profile, account and conversation a launch starts on. A space keeps the
 * account it ran on, since its conversation is there. Without brigade an agent
 * that took the place of an agent profile launches as that profile, unless
 * its conversation is on another account.
 */
export async function startOnRoster(
	profile: RosterProfile,
	stored: StoredConversations,
	brigade: LaunchBrigade,
): Promise<RosterStart> {
	const {name, roster} = profile;
	const {from} = roster;
	const before = stored.rosterLaunch(name);
	const {outcome, open} = await brigade.read();
	const why =
		outcome.kind === 'unreadable' && outcome.timedOut
			? undefined
			: open === 'no'
				? 'the installed brigade has no "open" command; update it'
				: unreadable(outcome);
	if (why !== undefined) {
		if (from && (before === undefined || before.sharesAccount))
			return withoutBrigade(name, from, stored, why);
		if (open === 'no' || roster.agent.routes.length === 0)
			return {kind: 'failed', reason: `${name} can't start: ${why}`};
	}

	const launch = withRoutesOf(roster, outcome);
	if (launch.agent.routes.length === 0)
		return {
			kind: 'failed',
			reason: `${name} can't start: brigade took too long to answer`,
		};
	const routes = routesFor(launch);
	const warnings: string[] = [];
	if (from?.refusedEffort)
		warnings.push(
			`${launch.agent.name} takes no effort "${from.refusedEffort}", which agent profile "${from.profile.name}" names, so it runs at its default`,
		);
	const has = (account: string | null | undefined): account is string =>
		routes.some(route => route.account === account);
	const known = roster.account ?? before?.account;
	if (known !== undefined && !has(known))
		warnings.push(
			`${name} ran on brigade's account ${known}, which it no longer has, so its conversation won't resume`,
		);
	const carried =
		known === undefined &&
		from &&
		stored.sessionId(from.profile.name) !== undefined
			? from.account
			: undefined;
	const account = has(known)
		? known
		: has(carried)
			? carried
			: await freshAccount(launch, outcome, brigade);
	if (account === null)
		return {
			kind: 'failed',
			reason: `${name} can't start: brigade's roster reads a variable that isn't set for its account`,
		};
	const sharesAccount = from !== undefined && account === from.account;
	return {
		kind: 'start',
		profile: onAccount({...profile, roster: launch}, account),
		record: {account, from: from?.profile.name ?? null, sharesAccount},
		sessionId:
			account === known
				? stored.sessionId(name)
				: known === undefined && sharesAccount
					? stored.sessionId(from.profile.name)
					: undefined,
		warnings,
	};
}

function unreadable(
	outcome: BrigadeOutcome<CapacityReading>,
): string | undefined {
	switch (outcome.kind) {
		case 'read': {
			return undefined;
		}

		case 'unreadable': {
			return outcome.reason;
		}

		case 'off':
		case 'not-installed': {
			return "brigade isn't installed";
		}
	}
}

/** Still recorded as the roster's agent where its account is known, so the next launch is on the roster again. */
function withoutBrigade(
	name: string,
	{profile, account}: NonNullable<RosterLaunch['from']>,
	stored: StoredConversations,
	why: string,
): RosterStart {
	const warnings = [
		`${name} starts without brigade, as agent profile "${profile.name}": ${why}`,
	];
	const sessionId = stored.sessionId(profile.name);
	return account === null
		? {kind: 'start', profile, record: undefined, sessionId, warnings}
		: {
				kind: 'start',
				profile: {...profile, name},
				record: {account, from: profile.name, sharesAccount: true},
				sessionId,
				warnings,
			};
}

async function freshAccount(
	launch: RosterLaunch,
	outcome: BrigadeOutcome<CapacityReading>,
	brigade: LaunchBrigade,
): Promise<string | null> {
	const candidatesIn = (from: BrigadeOutcome<CapacityReading>): Candidate[] => {
		const read =
			from.kind === 'read'
				? from.reading.agents.find(({name}) => name === launch.agent.name)
				: undefined;
		return routesFor(launch).map(route => ({
			route,
			read: read?.routes.find(({account}) => account === route.account),
		}));
	};

	const candidates = candidatesIn(outcome);
	const now = brigade.now();
	if (
		candidates.length < 2 ||
		!candidates.some(candidate => isStale(candidate, now))
	)
		return chooseAccount(candidates);
	const refreshed = await brigade.refresh();
	return chooseAccount(
		refreshed.kind === 'read' ? candidatesIn(refreshed) : candidates,
	);
}
