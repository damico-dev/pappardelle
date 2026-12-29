// `pappardelle switch-agent` and `pappardelle handoff`: asking for an agent
// switch, the detached process that carries it out, and what the new agent
// reads and records.

import path from 'node:path';
import {
	changedAgent,
	describeOutcome,
	handoffCli,
	type AgentSwitch,
	type StartAttempt,
} from './agent-switch.ts';
import {
	runAgentSwitch,
	type OldAgent,
	type SwitchRunDeps,
	type SwitchStart,
} from './agent-switch-run.ts';
import {
	ensuredRunning,
	prepareAgentLaunch,
	spaceAgentLaunch,
	storedConversations,
	storedLaunchOf,
} from './agent-launch.ts';
import {submitPrompt} from './agent-send.ts';
import type {AgentStateRead, AgentStateReport} from './agent-state.ts';
import type {SpaceRef, TerminalBackend} from './backend-port.ts';
import {
	readNeededRoster,
	startOnRoster,
	type LaunchBrigade,
} from './brigade/launch.ts';
import {onAccount, onOtherLogin} from './brigade/roster-profile.ts';
import {codexControlSocket, endThread} from './codex-app-server.ts';
import type {ConfigRepository} from './config-repository.ts';
import {bareAgentProfile, type ResolvedAgentProfile} from './config.ts';
import {
	cliHome,
	eventsWithin,
	gatherHandoff,
	handoffPages,
	patchedFiles,
	pruneHandoffs,
	readConversation,
	readIssue,
	saveHandoff,
	transcriptOf,
	worktreeMark,
	type CliHome,
	type IssueFound,
	type SpaceFacts,
} from './handoff-facts.ts';
import {
	HANDOFF_CLIS,
	HANDOFF_PARTS,
	type HandoffCli,
	type HandoffPart,
	type StoppedAt,
} from './handoff.ts';
import type {
	LaunchDefinition,
	LaunchDefinitions,
} from './launch-definitions.ts';
import {createLogger} from './logger.ts';
import {sameWork} from './agent-work.ts';
import type {IssueTrackerProvider} from './providers/types.ts';
import {processStarted} from './process-tree.ts';
import type {Job} from './schedule.ts';
import {profileSideCommand, sideCommandSpawn} from './side-command.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';
import {baseBranchOf} from './space-parents.ts';
import {readStations} from './space-parents-sqlite.ts';
import {spaceRole} from './space-role.ts';
import {lastRunAgentProfile, type LastRunLookup} from './space-state.ts';
import {MAIN_WORKTREE_KEY} from './space-utils.ts';
import {resolveBase} from './spaces-command.ts';
import type {StateDaos} from './state-daos.ts';
import {onStateDbChange} from './state-db-watch.ts';
import {
	childrenOf,
	parentOf,
	supervisorOf,
	type Caller,
	type Stations,
} from './station.ts';
import {draftIn} from './agent-screen.ts';
import {describeJob, formatWholePrompt} from './supervise-format.ts';
import {pathSegment} from './program-status-monitor.ts';
import {DEFAULT_REPO_STATE_ROOT} from './tui-marker.ts';
import {getWorktreePath} from './tmux.ts';

const log = createLogger('agent-switch');

/** How long the Codex daemon has to answer each call. */
const DAEMON_MS = 10_000;

export type SwitchCommandDeps = {
	repo: string;
	mainRoot: string;
	daos: Pick<
		StateDaos,
		| 'agentSessions'
		| 'agentSwitches'
		| 'questionRelays'
		| 'registry'
		| 'schedules'
		| 'spaceIdentities'
		| 'spaceParents'
		| 'spaceState'
		| 'dbPath'
	>;
	config: Pick<ConfigRepository, 'current' | 'refresh'>;
	definitions: LaunchDefinitions;
	brigade: LaunchBrigade;
	tracker: Pick<IssueTrackerProvider, 'name' | 'buildIssueUrl'>;
	/** The backend this process may end sessions with, which supervision may not. */
	backend(): Promise<TerminalBackend>;
	isPartnerAgent(key: string): Promise<boolean>;
	readState(key: string): Promise<AgentStateRead>;
	/** The report with its usage limit looked up where the agent left it open. */
	withLimit(report: AgentStateReport): Promise<AgentStateReport>;
	/** Starts the process that carries the switch out, or says why it can't. */
	spawnRunner(id: string): string | null;
	removeTimer(job: Job): Promise<void>;
	stateRoot?: string;
	now(): Date;
};

export type SwitchRequest = {
	key: string;
	agentProfile: string;
	interrupt: boolean;
	note: string | null;
	caller: Caller;
	/** idow opens a closed space on this profile, and launches it itself when there is nothing to hand over. */
	reopen: boolean;
};

export type SwitchRequested =
	| {kind: 'started'; id: string}
	| {kind: 'refused'; reason: string}
	/** `reopen` only: the space opens without a handoff. Null when there was no other agent before. */
	| {kind: 'no-handoff'; reason: string | null};

function stationsOf(deps: SwitchCommandDeps): Stations {
	const read = readStations(deps.daos);
	if (read.kind === 'stations') return read.stations;
	throw new Error("the repo's spaces can't be read", {cause: read.error});
}

/**
 * What the space's agent runs on now, by the space's own record. Its name may
 * have no definition any more: its CLI is then the one whose files hold its
 * conversation.
 */
async function runningOn(
	key: string,
	lastRun: LastRunLookup,
	worktree: string,
	{daos, definitions}: SwitchCommandDeps,
): Promise<LaunchDefinition> {
	if (lastRun.kind === 'none') return definitions.configured(key);
	if (lastRun.kind === 'unreadable')
		return {
			kind: 'undefined',
			reason: `what ${key}'s agent runs on can't be read`,
		};
	const {name} = lastRun;
	const found = definitions.recorded(key, name);
	if (found.kind === 'defined') return found;
	const sessionId = storedConversations(key, daos).sessionId(name);
	if (sessionId !== undefined)
		for (const cli of HANDOFF_CLIS) {
			const profile = bareAgentProfile(name, cli);
			if (await transcriptOf(cliHome(cli, profile, worktree), sessionId))
				return {kind: 'defined', profile};
		}

	return {
		kind: 'undefined',
		reason: `${key} runs on ${found.reason}`,
	};
}

/** Whether `caller` may switch the space: the chef, main, the space itself and its supervisor. */
function maySwitch(caller: Caller, key: string, stations: Stations): boolean {
	return (
		caller.kind !== 'space' ||
		caller.key === key ||
		caller.key === MAIN_WORKTREE_KEY ||
		caller.key === supervisorOf(stations, key)
	);
}

function commandFound(
	profile: Pick<ResolvedAgentProfile, 'command' | 'env' | 'roster'>,
): boolean {
	if (profile.roster) return Bun.which(profile.roster.brigade) !== null;
	const side = profileSideCommand(profile);
	// A command line that can't be read is the shell's to find.
	if (!side) return true;
	const {executable, env} = sideCommandSpawn(side);
	return Bun.which(executable, {PATH: env['PATH'] ?? ''}) !== null;
}

/** The agent to switch to with its account chosen, or why it can't start. */
async function switchTarget(
	key: string,
	profile: ResolvedAgentProfile,
	{daos, brigade}: Pick<SwitchCommandDeps, 'daos' | 'brigade'>,
): Promise<LaunchDefinition> {
	const {roster} = profile;
	if (!roster) return {kind: 'defined', profile};
	const start = await startOnRoster(
		{...profile, roster},
		storedConversations(key, daos),
		brigade,
	);
	if (start.kind === 'failed') return {kind: 'undefined', reason: start.reason};
	// The old agent isn't ended for one that likely can't start.
	if (start.unread !== undefined)
		return {
			kind: 'undefined',
			reason: `${profile.name} can't start: ${start.unread}`,
		};
	return {kind: 'defined', profile: {...start.profile, name: profile.name}};
}

/**
 * Checks everything that can be checked while the old agent still runs, and
 * starts the switch. A refusal has changed nothing.
 */
export async function requestSwitch(
	{key, agentProfile: askedFor, interrupt, note, caller, reopen}: SwitchRequest,
	deps: SwitchCommandDeps,
): Promise<SwitchRequested> {
	const refused = (reason: string) =>
		({kind: reopen ? 'no-handoff' : 'refused', reason}) as const;
	const {daos, definitions} = deps;
	if (key === MAIN_WORKTREE_KEY)
		return refused(
			'the main checkout keeps its configured agent profile; change it in the config',
		);
	if (await deps.isPartnerAgent(key))
		return refused(
			`${key} is a partner agent; change its agent_profile under agents:`,
		);
	await readNeededRoster(deps.config, {
		wanted: askedFor,
		brigade: deps.brigade,
	});
	const {load} = deps.config.current();
	if (load.kind !== 'valid')
		return refused(
			load.kind === 'invalid'
				? 'the config is invalid; see pappardelle config check'
				: 'there is no config, so there is no other agent profile',
		);
	const stations = stationsOf(deps);
	if (!reopen && !maySwitch(caller, key, stations))
		return refused(
			`only the chef, the sous-chef, ${key} and its supervisor @${supervisorOf(stations, key)} may switch it to another agent`,
		);
	if (!reopen && !stations.open.has(key))
		return refused(
			`${key} is not open; open it with --agent-profile ${askedFor} instead`,
		);
	const underWay = await daos.agentSwitches.underWay(key);
	if (underWay)
		return {
			kind: 'refused',
			reason: `${key} is already being switched (${underWay.id})`,
		};
	const wanted = definitions.named(key, askedFor);
	if (wanted.kind === 'undefined') return refused(wanted.reason);
	const agentProfile = wanted.profile.name;
	const standsInFor =
		askedFor === agentProfile
			? daos.spaceState.rosterLaunches(key).get(agentProfile)?.from
			: askedFor;
	const already = () =>
		reopen
			? ({kind: 'no-handoff', reason: null} as const)
			: refused(
					`${key} already runs on ${agentProfile}${standsInFor ? `, brigade's agent for ${standsInFor}` : ''}`,
				);
	const lastRun = lastRunAgentProfile(key, daos);
	if (reopen && lastRun.kind === 'none') return already();
	if (lastRun.kind === 'last-run' && lastRun.name === agentProfile)
		return already();
	const worktree = await getWorktreePath(daos.spaceIdentities, key);
	if (worktree === null) return refused(`${key} has no worktree`);
	const running = await runningOn(key, lastRun, worktree, deps);
	if (running.kind === 'undefined') return refused(running.reason);
	const old = running.profile;
	const from = old.name;
	if (from === agentProfile) return already();
	const fromCli = handoffCli(old);
	for (const [name, cli] of [
		[from, fromCli],
		[agentProfile, handoffCli(wanted.profile)],
	])
		if (cli === null)
			return refused(
				`${name} runs neither Claude, Codex nor agy, the agents a handoff can be made for`,
			);
	if (!commandFound(wanted.profile))
		return refused(`${agentProfile}'s command is not installed`);
	const backend = await deps.backend();
	if (!backend.runtime.endAgent)
		return refused(`the ${backend.name} backend can't switch agents`);
	const own = caller.kind === 'space' && caller.key === key;
	const read = await deps.readState(key);
	if (read.kind === 'unavailable')
		return refused(`${key}'s terminal can't be reached: ${read.reason}`);
	if (read.report.state === 'working' && !interrupt && !own)
		return refused(
			`${key} is in the middle of a turn. Wait until it is idle, or pass --interrupt to end it as it is`,
		);
	const sessionId = storedConversations(key, daos).sessionId(from) ?? null;
	if (reopen && sessionId === null)
		return refused(`no conversation of ${from} is on record`);
	const chosen = await switchTarget(key, wanted.profile, deps);
	if (chosen.kind === 'undefined') return refused(chosen.reason);
	const target = chosen.profile;
	// Without brigade it may start as the profile it stands for.
	if (!commandFound(target))
		return refused(`${agentProfile}'s command is not installed`);
	const id = crypto.randomUUID().slice(0, 8);
	const begun = await daos.agentSwitches.begin({
		id,
		key,
		from: {agentProfile: from, cli: fromCli!, sessionId},
		to: {
			agentProfile,
			cli: handoffCli(target)!,
			...(wanted.profile.roster && {
				roster: {name: askedFor, account: target.roster?.account ?? null},
			}),
		},
		requestedBy: caller.kind === 'space' ? caller.key : null,
		note,
		interrupt,
		reopen,
		startedAt: deps.now().toISOString(),
		runner: null,
		phase: 'ending',
		outcome: null,
		takeUp: null,
	});
	if (begun.kind === 'under-way')
		return {
			kind: 'refused',
			reason: `${key} is already being switched (${begun.id})`,
		};
	const problem = deps.spawnRunner(id);
	if (problem === null) return {kind: 'started', id};
	const reason = `its process could not be started (${problem})`;
	await daos.agentSwitches.finish(id, {kind: 'nothing-changed', reason});
	return refused(reason);
}

/** `cut-off`: its runner died before it was over. */
type Followed = {kind: 'followed' | 'cut-off'; row: AgentSwitch};

/** Follows a switch until it is over, or until the new agent runs. */
export async function followSwitch(
	id: string,
	until: 'over' | 'awaiting',
	{daos}: Pick<SwitchCommandDeps, 'daos'>,
): Promise<Followed> {
	for (;;) {
		const row = daos.agentSwitches.get(id);
		if (!row) throw new Error(`No agent switch ${id}`);
		if (row.outcome || row.phase === until) return {kind: 'followed', row};
		const underWay = await daos.agentSwitches.underWay(row.key);
		if (underWay?.id !== id) {
			// It may have ended since the row was read.
			const last = daos.agentSwitches.get(id) ?? row;
			return {kind: last.outcome ? 'followed' : 'cut-off', row: last};
		}

		await stateChange(daos.dbPath, 5000);
	}
}

async function stateChange(dbPath: string, ms: number): Promise<void> {
	return new Promise(resolve => {
		const done = () => {
			clearTimeout(timer);
			stop();
			resolve();
		};

		const timer = setTimeout(done, ms);
		const stop = onStateDbChange(dbPath, done);
	});
}

function handoffDir(deps: SwitchCommandDeps, key: string, id = ''): string {
	return path.join(
		deps.stateRoot ?? DEFAULT_REPO_STATE_ROOT,
		deps.repo,
		'handoffs',
		pathSegment(key),
		id,
	);
}

function stoppedAt(read: AgentStateRead): StoppedAt {
	if (read.kind !== 'report') return {kind: 'not-running'};
	const {state, prompt, usageLimit, failure} = read.report;
	switch (state) {
		case 'question': {
			return prompt?.kind === 'question'
				? {
						kind: 'question',
						questions: prompt.questions.map(({question, options}) => ({
							question,
							options: options.map(({label}) => label),
						})),
					}
				: {kind: 'interrupted'};
		}

		case 'permission': {
			return {
				kind: 'permission',
				request: prompt
					? formatWholePrompt(prompt).join('\n')
					: 'a call that could not be read',
			};
		}

		case 'usage_limit': {
			return {kind: 'usage-limit', resetsAt: usageLimit?.resetAt ?? null};
		}

		case 'working': {
			return {kind: 'interrupted'};
		}

		case 'exited':
		case 'no_session': {
			return {kind: 'not-running'};
		}

		case 'auth':
		case 'dialog':
		case 'draft':
		case 'idle': {
			// Codex offers a cheaper model in a dialog over its limit notice.
			if (usageLimit)
				return {kind: 'usage-limit', resetsAt: usageLimit.resetAt};
			return failure
				? {kind: 'failed', error: failure.message ?? failure.error}
				: {kind: 'idle'};
		}
	}
}

/** What the old agent's terminal tells of it. */
export function oldAgent(read: AgentStateRead): OldAgent {
	return {
		stopped: stoppedAt(read),
		draft: read.kind === 'report' ? draftIn(read.report) : null,
		queued: [],
	};
}

/** The prompt that sends the new agent to its handoff. */
export function handoffPrompt(key: string, conversation: StartAttempt): string {
	const why = {
		copy: `Pappardelle switched ${key} to another agent profile, and you go on with a copy of the conversation so far.`,
		resume: `Pappardelle switched ${key} back to you. Another agent went on with the work since your last message.`,
		new: `Pappardelle switched ${key} to you from another agent. You take over its work in the same worktree.`,
	}[conversation.kind];
	return `${FROM_PAPPARDELLE} ${why} First read the handoff, every page of it: call the Pappardelle MCP tool space_handoff_read, or run "pappardelle handoff read" if you have no such tool. Then record that you took it up with space_handoff_accept, or "pappardelle handoff accept". Change nothing before that. Then go on with the work from where it stopped.`;
}

const REMINDER = `${FROM_PAPPARDELLE} You have not taken up the handoff of this space yet. Read every page with space_handoff_read (or "pappardelle handoff read"), then call space_handoff_accept (or "pappardelle handoff accept") with the task, your next step and the decisions that hold. If something keeps you from it, say what.`;

/** The steps of one switch as this machine takes them. */
async function runDeps(
	row: AgentSwitch,
	deps: SwitchCommandDeps,
): Promise<SwitchRunDeps> {
	const {daos, repo} = deps;
	const {key} = row;
	const {config} = deps.config.current();
	if (!config) throw new Error('the config is invalid');
	const worktree = await getWorktreePath(daos.spaceIdentities, key);
	if (worktree === null) throw new Error(`${key} has no worktree`);
	const {runtime, name: backendName} = await deps.backend();
	const space: SpaceRef = {repo, key};
	const state = daos.spaceState.read(key);
	// A name with no definition left, or one of another CLI by now, still has
	// its conversation in its own CLI's files.
	const profileOf = (name: string, cli: HandoffCli) => {
		const {roster} = row.to;
		const found =
			name === row.to.agentProfile
				? deps.definitions.named(key, roster?.name ?? name)
				: deps.definitions.recorded(key, name);
		if (found.kind === 'undefined') return bareAgentProfile(name, cli);
		const profile =
			found.profile.roster && roster?.account && name === row.to.agentProfile
				? onAccount(
						{...found.profile, roster: found.profile.roster},
						roster.account,
					)
				: found.profile;
		return handoffCli(profile) === cli ? profile : bareAgentProfile(name, cli);
	};

	const before = daos.registry.phase(key);
	const homeOf = (name: string, cli: HandoffCli): CliHome =>
		cliHome(cli, profileOf(name, cli), worktree);
	/** Only brigade knows where another login keeps its conversations. */
	const ownHome = ({
		agentProfile,
		cli,
	}: {
		agentProfile: string;
		cli: HandoffCli;
	}) => !onOtherLogin(profileOf(agentProfile, cli));
	const recorded = {
		agentProfile: state?.agentProfile,
		sessions: daos.agentSessions.records(key),
		launches: daos.spaceState.rosterLaunches(key),
	};
	let running: {agentProfile: string; cli: HandoffCli} = row.from;
	let startedAt = deps.now().toISOString();

	const start = async ({agentProfile, conversation, prompt}: SwitchStart) => {
		const {cli} = agentProfile === row.to.agentProfile ? row.to : row.from;
		const agent = spaceAgentLaunch(
			key,
			storedLaunchOf(key, daos),
			config,
			profileOf(agentProfile, cli),
		);
		const handoff = handoffPrompt(key, conversation);
		// A station chef's own prompt loads its skill, which a conversation that
		// goes on has already.
		const role = conversation.kind === 'new' ? agent.launch.prompt : undefined;
		const text =
			prompt?.kind === 'handoff'
				? role
					? `${role} ${handoff}`
					: handoff
				: prompt?.text;
		const {prompt: _role, ...rest} = agent.launch;
		startedAt = deps.now().toISOString();
		const outcome = await runtime.ensureAgent(space, {
			kind: 'start',
			forSwitch: true,
			prepare: async () =>
				prepareAgentLaunch(
					space,
					{
						...agent,
						worktreePath: worktree,
						conversation:
							conversation.kind === 'new'
								? conversation
								: {kind: conversation.kind, sessionId: conversation.sessionId},
						launch: {...rest, ...(text === undefined ? {} : {prompt: text})},
					},
					{
						backend: backendName,
						mainRepoRoot: () => deps.mainRoot,
						worktreePath: async () => worktree,
						stateDb: daos.dbPath,
						states: daos.spaceState,
						brigade: deps.brigade,
					},
				),
		});
		if (ensuredRunning(outcome)) running = {agentProfile, cli};

		return outcome;
	};

	const markWorktree = async () => worktreeMark(worktree);
	// Read once, before the old agent ends: a tracker may take a minute, and
	// the space has no agent while the handoff is written again.
	let issue: Promise<IssueFound> | undefined;

	const spaceFacts = async (
		old: OldAgent,
		attempt: StartAttempt,
	): Promise<SpaceFacts> => {
		const stations = stationsOf(deps);
		const now = daos.spaceState.read(key);
		const link = stations.parents.get(key);
		const supervisor = supervisorOf(stations, key);
		const sousChef = config.sous_chef?.enabled === true;
		const jobs = daos.schedules.list().filter(job => job.key === key);
		const queued = daos.schedules.queued(key);
		return {
			key,
			worktree,
			from: row.from,
			to: {
				...row.to,
				skillPrefix: profileOf(row.to.agentProfile, row.to.cli).skillPrefix,
			},
			covers: ({copy: 'pending', resume: 'since', new: 'full'} as const)[
				attempt.kind
			],
			role: spaceRole(key, sousChef, {
				stationChef: now?.stationChef === true,
				parent: parentOf(stations, key),
			}),
			supervisor:
				supervisor === MAIN_WORKTREE_KEY && !sousChef ? null : supervisor,
			children: await Promise.all(
				childrenOf(stations, key).map(async child => {
					const read = await deps.readState(child);
					return {
						key: child,
						title: daos.spaceState.read(child)?.issueTitle ?? null,
						state: read.kind === 'report' ? read.report.state : 'unknown',
					};
				}),
			),
			stopped: old.stopped,
			draft: old.draft,
			prs: (now?.prLinks ?? []).map(({url, number}) => ({
				url,
				pipeline: number === now?.prNumber ? (now.pipeline ?? null) : null,
			})),
			pending: {
				messages: old.queued,
				jobs: [
					...jobs
						.filter(job => job.kind !== 'after_limit')
						.map(job => ({id: job.id, what: describeJob(job)})),
					...(queued === null
						? []
						: [{id: 'queued', what: `with the next of them: ${queued}`}]),
				],
				dropped: jobs.flatMap(job =>
					job.kind === 'after_limit' ? [job.message] : [],
				),
				relays: daos.questionRelays
					.list()
					.filter(relay => relay.relayer === key && relay.state.kind === 'open')
					.map(relay => `@${relay.key}: ${relay.question}`),
			},
			issueUrl: deps.tracker.buildIssueUrl(key) || null,
			base: await resolveBase(
				worktree,
				(link && baseBranchOf(link)) ?? undefined,
			),
		};
	};

	const fromHome = homeOf(row.from.agentProfile, row.from.cli);
	const toHome = homeOf(row.to.agentProfile, row.to.cli);
	const limitJobs = () =>
		daos.schedules
			.list()
			.filter(job => job.key === key && job.kind === 'after_limit');
	return {
		switches: daos.agentSwitches,
		sharesHome:
			fromHome.dir === toHome.dir && ownHome(row.from) && ownHome(row.to),
		now: deps.now,
		waitForChange: async ms => stateChange(daos.dbPath, ms),
		spaceOpen() {
			const lookup = daos.registry.phase(key);
			switch (lookup.kind) {
				case 'phase': {
					if (lookup.phase !== 'starting') return lookup.phase === 'open';
					// One that was open was closed since, and is being opened again.
					return before.kind === 'phase' && before.phase === 'starting';
				}

				// idow run by hand registers no space, so there it is no news.
				case 'unknown': {
					return before.kind !== 'phase';
				}

				// No word that it closed.
				case 'unreadable': {
					return true;
				}
			}
		},
		readState: async () => deps.readState(key),
		describeOld: oldAgent,
		withLimit: async read =>
			read.kind === 'report'
				? {kind: 'report', report: await deps.withLimit(read.report)}
				: read,
		goesOnAfterLimit: () => limitJobs().length > 0,
		async writeHandoff(stints, old, attempt) {
			await saveHandoff(
				handoffDir(deps, key, row.id),
				await gatherHandoff(await spaceFacts(old, attempt), {
					stints,
					since: attempt.kind === 'resume' ? attempt.since : null,
					homeOf,
					issue: await (issue ??= readIssue(
						key,
						deps.tracker.name,
						deps.mainRoot,
					)),
				}),
			);
			await pruneHandoffs(
				handoffDir(deps, key),
				daos.agentSwitches.list(key).map(({id}) => id),
			);
		},
		async endAgent() {
			const ended = await runtime.endAgent!(space);
			if (
				ended.kind !== 'killed' ||
				running.cli !== 'codex' ||
				!ownHome(running)
			)
				return ended;
			const threadId = storedConversations(key, daos).sessionId(
				running.agentProfile,
			);
			if (!threadId) return ended;
			// Codex's daemon goes on with a turn its TUI left.
			const home = homeOf(running.agentProfile, 'codex');
			const thread = await endThread(
				codexControlSocket({CODEX_HOME: home.dir}),
				threadId,
				DAEMON_MS,
			);
			switch (thread.kind) {
				case 'not-in-daemon': {
					return ended;
				}

				case 'ended': {
					return {...ended, queued: thread.queued};
				}

				case 'unavailable': {
					const {reason, queued} = thread;
					return {kind: 'failed', reason, queued};
				}
			}
		},
		start,
		async restoreRecords() {
			await daos.agentSessions.restore(key, recorded.sessions);
			await daos.spaceState.write(key, {agentProfile: recorded.agentProfile});
			await daos.spaceState.restoreRosterLaunches(key, recorded.launches);
		},
		markWorktree,
		async didWork(mark) {
			const {agentProfile, cli} = running;
			return !(await sameWork(mark, markWorktree, async () => {
				const sessionId = storedConversations(key, daos).sessionId(
					agentProfile,
				);
				if (!sessionId) return null;
				const home = homeOf(agentProfile, cli);
				const transcript = await transcriptOf(home, sessionId);
				return transcript === null
					? null
					: eventsWithin(
							await readConversation(home, transcript),
							{begun: startedAt, ended: startedAt},
							true,
						);
			}));
		},
		async remind() {
			const sent = await submitPrompt(runtime, space, REMINDER, {
				forSwitch: true,
			});
			if (sent !== 'sent')
				log.warn(
					`Could not remind ${key} of its handoff: ${typeof sent === 'string' ? sent : sent.reason}`,
				);
		},
		// Their limit was the old agent's. Kept until now, since a switch that
		// goes back still needs them.
		async takenUp() {
			for (const job of limitJobs()) {
				await daos.schedules.delete(job.id);
				await deps.removeTimer(job);
			}
		},
	};
}

/** Carries out a switch that was asked for, in the process started for it. */
export async function carryOutSwitch(
	id: string,
	deps: SwitchCommandDeps,
): Promise<{row: AgentSwitch; text: string}> {
	const {agentSwitches} = deps.daos;
	const row = agentSwitches.get(id);
	if (!row) throw new Error(`No agent switch ${id}`);
	await agentSwitches.update(id, {
		runner: {
			pid: process.pid,
			started: (await processStarted(process.pid)) ?? '',
		},
	});
	let outcome;
	try {
		outcome = await runAgentSwitch(id, await runDeps(row, deps));
	} catch (error) {
		log.error(`The agent switch ${id} of ${row.key} failed`, error as Error);
		const {phase} = agentSwitches.get(id) ?? row;
		outcome = {
			kind: phase === 'ending' ? 'nothing-changed' : 'stopped',
			reason: (error as Error).message,
		} as const;
		await agentSwitches.finish(id, outcome);
	}

	log.info(`Agent switch ${id}: ${describeOutcome(row, outcome)}`);
	return {row: {...row, outcome}, text: describeOutcome(row, outcome)};
}

type HandoffAnswer =
	| {kind: 'ok'; text: string}
	| {kind: 'refused'; reason: string};

/** The switch whose handoff the space's agent may read: the unfinished one, else the last one that held. */
async function handoffOf(
	key: string,
	{agentSwitches}: SwitchCommandDeps['daos'],
): Promise<AgentSwitch | null> {
	return (
		(await agentSwitches.underWay(key)) ??
		(await agentSwitches.cutOff(key)) ??
		agentSwitches.list(key).findLast(past => changedAgent(past)) ??
		null
	);
}

/** One page of a part of the space's handoff, recorded as read. */
export async function readHandoff(
	key: string,
	{part, page}: {part: HandoffPart; page: number},
	deps: SwitchCommandDeps,
): Promise<HandoffAnswer> {
	const row = await handoffOf(key, deps.daos);
	if (!row)
		return {
			kind: 'refused',
			reason: `${key} has no handoff. If yours is another space, pass its key with --space, or call this from its worktree`,
		};
	const pages = await handoffPages(handoffDir(deps, key, row.id), part);
	if (!pages)
		return {
			kind: 'refused',
			reason: `The handoff has no ${part} part. Its parts: ${HANDOFF_PARTS.join(', ')}`,
		};
	const text = pages[page - 1];
	if (text === undefined)
		return {
			kind: 'refused',
			reason: `The ${part} part has ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}`,
		};
	await deps.daos.agentSwitches.recordRead(row.id, part, page);
	const next =
		page < pages.length
			? `Read page ${page + 1} next`
			: part === 'handoff' && row.takeUp === null
				? 'That was the last page. Now record that you took the handoff up: space_handoff_accept, or pappardelle handoff accept'
				: 'That was the last page';
	return {
		kind: 'ok',
		text: `[${part}, page ${page} of ${pages.length}]\n\n${text}\n\n[${next}]`,
	};
}

/** Records that the space's new agent read the handoff and goes on with the work. */
export async function acceptHandoff(
	key: string,
	takeUp: {task: string; nextStep: string; decisions: string[]},
	deps: SwitchCommandDeps,
): Promise<HandoffAnswer> {
	const {agentSwitches, spaceIdentities} = deps.daos;
	const refused = (reason: string) => ({kind: 'refused', reason}) as const;
	const underWay = await agentSwitches.underWay(key);
	const row = underWay ?? (await agentSwitches.cutOff(key));
	const none = refused(`${key} has no handoff waiting to be taken up`);
	if (row === null) return none;
	const dir = handoffDir(deps, key, row.id);
	const pages = await handoffPages(dir, 'handoff');
	if (pages === null) return refused("The handoff can't be read");
	const read = agentSwitches.reads(row.id, 'handoff');
	const unread = pages.flatMap((_, index) =>
		read.has(index + 1) ? [] : [index + 1],
	);
	if (unread.length > 0)
		return refused(
			`Read the whole handoff first. Not read yet: page ${unread.join(', ')} of ${pages.length}`,
		);
	const worktree = await getWorktreePath(spaceIdentities, key);
	const {lost, changed} =
		worktree === null
			? {lost: [], changed: []}
			: await patchedFiles(dir, worktree);
	if (!(await agentSwitches.accept(row.id, takeUp))) return none;
	// Its process died, so a new one settles the switch as that one would have.
	if (underWay === null) {
		const problem = deps.spawnRunner(row.id);
		if (problem !== null) {
			log.warn(`Could not settle agent switch ${row.id}: ${problem}`);
			await agentSwitches.finish(row.id, {kind: 'taken-up'});
		}
	}

	return {
		kind: 'ok',
		text: [
			'Recorded. Go on with the work.',
			lost.length > 0 &&
				`These files had uncommitted changes when you took over, and have none now: ${lost.join(', ')}. Unless you meant that, take them from the handoff's patch part before you go on.`,
			changed.length > 0 &&
				`These files changed since the handoff was written: ${changed.join(', ')}. If you didn't change them, compare them with its patch part.`,
		]
			.filter(Boolean)
			.join('\n\n'),
	};
}
