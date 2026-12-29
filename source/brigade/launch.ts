// Starting a space on an agent of brigade's roster: the account it starts on,
// and what it launches on instead when brigade can't be read.

import {checkAgentProfile, getDefaultHomeConfigDir} from '../config.ts';
import type {ConfigRepository, ConfigSnapshot} from '../config-repository.ts';
import type {ResolvedAgentProfile} from '../resolved-agent-profile.ts';
import {openBrigade} from './cli.ts';
import {readRoster, rosterPath, type RosterRead} from './kept-roster.ts';
import {
	LAUNCH_READ_TIMEOUT_MS,
	LAUNCH_REFRESH_TIMEOUT_MS,
	STALE_AFTER_MS,
} from './limits.ts';
import type {BrigadeOutcome, BrigadeRoute, CapacityReading} from './port.ts';
import {isOwnLogin} from './profile-match.ts';
import type {RosterAgent} from './roster.ts';
import {preferredRoute, roomOf, type Room} from './room.ts';
import {
	onAccount,
	routesFor,
	type RosterLaunch,
	type RosterProfile,
	type RosterRecord,
} from './roster-profile.ts';
import {rosterOf} from './roster.ts';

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
			/** Why brigade can't be read, for a launch from the kept roster, which `brigade open` may refuse too. */
			unread?: string;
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

/** Whether the kept roster may be what stands in the way of a launch, on `wanted` where one is asked for, so it is read again first. */
const needsRoster = (
	{roster, load}: ConfigSnapshot,
	wanted?: string,
): boolean => {
	switch (roster.kind) {
		case 'off': {
			return false;
		}

		case 'none':
		case 'no-open': {
			return true;
		}

		// The name in the way may be of an agent that brigade has only now.
		case 'kept': {
			return (
				load.kind === 'invalid' ||
				(load.kind === 'valid' &&
					wanted !== undefined &&
					checkAgentProfile(load.config, wanted).kind === 'unknown')
			);
		}
	}
};

/** Reads brigade's roster again where the kept one doesn't do, before a launch or a look at a name. */
export async function readNeededRoster(
	config: Pick<ConfigRepository, 'current' | 'refresh'>,
	{
		wanted,
		brigade = launchBrigade(config),
	}: {wanted?: string; brigade?: Pick<LaunchBrigade, 'read'>} = {},
): Promise<void> {
	if (!needsRoster(config.current(), wanted)) return;
	await brigade.read();
	await config.refresh();
}

/**
 * Keeps the roster of a running TUI current: read when brigade is on at the
 * start or is turned on later, and again when the config can't do with the kept
 * one. Resolves once the first launch has what it needs.
 */
export async function followRoster(
	config: ConfigRepository,
	notice: (message: string) => void,
	brigade: Pick<LaunchBrigade, 'read'> = launchBrigade(config),
): Promise<void> {
	let isOn = false;
	let isSaid = false;
	let reading: Promise<void> | undefined;
	const read = async () => {
		reading ??= brigade
			.read()
			.then(async () => {
				await config.refresh();
			})
			.finally(() => {
				reading = undefined;
			});
		return reading;
	};

	const follow = async (snapshot: ConfigSnapshot) => {
		const wasOn = isOn;
		isOn = snapshot.roster.kind !== 'off';
		if (needsRoster(snapshot)) await read();
		else if (isOn && !wasOn) void read();
		if (isSaid || config.current().roster.kind !== 'no-open') return;
		isSaid = true;
		notice(
			'The installed brigade has no "open" command, so spaces launch on the agent profiles of the config. Update brigade to use its roster',
		);
	};

	config.observe(snapshot => {
		void follow(snapshot);
	});
	await follow(config.current());
}

/** An account a launch may run on, with what brigade has read of it. */
type Candidate = {account: string; read: BrigadeRoute | undefined};

const isStale = ({read}: Candidate, now: number): boolean =>
	read !== undefined &&
	// An account on its own server has no quotas to read.
	read.serving.length === 0 &&
	(read.quotasReadAt === null || now - read.quotasReadAt > STALE_AFTER_MS);

const roomAt = ({read}: Candidate): Room =>
	read ? roomOf(read) : {kind: 'unknown', why: 'unreadable'};

const unsetVariable = ({read}: Candidate): string | undefined =>
	read?.state.kind === 'unset-var' ? read.state.variable : undefined;

/** The route of the agent on `account` as brigade has it now. */
const routeNow = (
	outcome: BrigadeOutcome<CapacityReading>,
	agent: string,
	account: string,
): BrigadeRoute | undefined =>
	outcome.kind === 'read'
		? outcome.reading.agents
				.find(({name}) => name === agent)
				?.routes.find(route => route.account === account)
		: undefined;

/** The launch with the agent's routes as brigade has them now, or undefined when it has the agent no more. */
function withRoutesOf(
	launch: RosterLaunch,
	outcome: BrigadeOutcome<CapacityReading>,
): RosterLaunch | undefined {
	if (outcome.kind !== 'read') return launch;
	const now = rosterOf(outcome.reading.agents).find(
		({name}) => name === launch.agent.name,
	);
	// One in place of an agent profile stays on the harness it had.
	const harnesses = new Set(launch.agent.routes.map(({harness}) => harness));
	const routes = now?.routes.filter(
		({harness}) => !launch.from || harnesses.has(harness),
	);
	return now && routes?.length
		? {...launch, agent: {...now, routes}}
		: undefined;
}

const accountWithoutBrigade = ({routes}: RosterAgent): string | null =>
	(
		routes.find(route => isOwnLogin(route)) ??
		(routes.length === 1 ? routes[0] : undefined)
	)?.account ?? null;

/** The launch at its agent's default where the account it has to run on, or every account, doesn't take the effort. */
function withTakenEffort(
	launch: RosterLaunch,
	known: string | undefined,
): {launch: RosterLaunch; refused: string | undefined} {
	const {effort, agent} = launch;
	if (effort === null) return {launch, refused: launch.from?.refusedEffort};
	const routes = routesFor(launch);
	const isOnKnown = (on: ReadonlyArray<{account: string}>) =>
		on.some(({account}) => account === known);
	return routes.length === 0 || (isOnKnown(agent.routes) && !isOnKnown(routes))
		? {launch: {...launch, effort: null}, refused: effort}
		: {launch, refused: undefined};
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
	const failed = (reason: string) =>
		({kind: 'failed', reason: `${name} can't start: ${reason}`}) as const;
	// Undefined where the conversation is on another account than the profile's.
	const old = before === undefined || before.sharesAccount ? from : undefined;
	const why =
		open === 'no'
			? 'the installed brigade has no "open" command; update it'
			: outcome.kind === 'unreadable' && outcome.timedOut
				? undefined
				: unreadable(outcome);
	if (why !== undefined) {
		if (old) return withoutBrigade(name, old, stored, why);
		if (open === 'no' || roster.agent.routes.length === 0) return failed(why);
	}

	const current = withRoutesOf(roster, outcome);
	if (!current) {
		const gone = `brigade's roster has no agent "${roster.agent.name}"`;
		return old ? withoutBrigade(name, old, stored, gone) : failed(gone);
	}

	if (current.agent.routes.length === 0)
		return failed('brigade took too long to answer');
	const known = roster.account ?? before?.account;
	const {launch, refused} = withTakenEffort(current, known);
	// The conversation of the profile it stands for, or of one that had its
	// name while brigade was off, which ran on the harness's own login, or on
	// the one account of a wrapper named as the agent.
	const earlier = from
		? {name: from.profile.name, account: from.account}
		: {
				name,
				account: accountWithoutBrigade(launch.agent),
			};
	const chosen = await accountOf(launch, {
		known,
		carried:
			stored.sessionId(earlier.name) === undefined ? null : earlier.account,
		outcome,
		brigade,
	});
	if (chosen.kind === 'unset-var')
		return failed(
			`brigade's account ${chosen.account} reads the variable ${chosen.variable}, which isn't set`,
		);
	const {account} = chosen;
	const warnings = [
		...(why === undefined
			? []
			: [`${name} starts on brigade's roster as last read: ${why}`]),
		...(refused === undefined
			? []
			: [
					`${launch.agent.name} takes no effort "${refused}", so it runs at its default`,
				]),
		...(known === undefined || known === account
			? []
			: [
					`${name} ran on brigade's account ${known}, which it no longer has, so its conversation won't resume`,
				]),
	];
	const sharesAccount = from !== undefined && account === from.account;
	return {
		kind: 'start',
		profile: onAccount({...profile, roster: launch}, account),
		record: {account, from: from?.profile.name ?? null, sharesAccount},
		sessionId:
			account === known
				? stored.sessionId(name)
				: known === undefined && account === earlier.account
					? stored.sessionId(earlier.name)
					: undefined,
		warnings,
		...(why !== undefined && {unread: why}),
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

type ChosenAccount =
	| {kind: 'account'; account: string}
	/** Its login is read from a variable that isn't set. */
	| {kind: 'unset-var'; account: string; variable: string};

/**
 * The account a launch runs on: the one it ran on before, else the one that
 * has the conversation it carries on, else the first with room.
 */
async function accountOf(
	launch: RosterLaunch,
	{
		known,
		carried,
		outcome,
		brigade,
	}: {
		known: string | undefined;
		carried: string | null;
		outcome: BrigadeOutcome<CapacityReading>;
		brigade: LaunchBrigade;
	},
): Promise<ChosenAccount> {
	const candidates = routesFor(launch).map(({account}) => ({
		account,
		read: routeNow(outcome, launch.agent.name, account),
	}));
	const usable = candidates.filter(
		candidate => unsetVariable(candidate) === undefined,
	);
	const only =
		candidates.find(({account}) => account === known) ??
		(usable.length === 0 ? candidates[0] : undefined);
	if (only) {
		const {account} = only;
		const variable = unsetVariable(only);
		return variable === undefined
			? {kind: 'account', account}
			: {kind: 'unset-var', account, variable};
	}

	const account =
		known === undefined && usable.some(({account}) => account === carried)
			? carried
			: null;
	return {
		kind: 'account',
		account:
			account ?? (await freshAccount(launch.agent.name, usable, brigade)),
	};
}

/** The first account with room, by quotas read again where there is a choice and they are old. */
async function freshAccount(
	agent: string,
	candidates: readonly Candidate[],
	brigade: LaunchBrigade,
): Promise<string> {
	const now = brigade.now();
	let latest = candidates;
	if (
		candidates.length > 1 &&
		candidates.some(candidate => isStale(candidate, now))
	) {
		const refreshed = await brigade.refresh();
		if (refreshed.kind === 'read')
			latest = candidates.map(({account}) => ({
				account,
				read: routeNow(refreshed, agent, account),
			}));
	}

	return (
		preferredRoute(
			latest.map(candidate => ({
				account: candidate.account,
				room: roomAt(candidate),
			})),
		)?.account ?? candidates[0]!.account
	);
}
