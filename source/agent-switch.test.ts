import {expect, test} from 'bun:test';
import {reportOf} from '../test/helpers/relay-screens.ts';
import {testState} from '../test/helpers/state.ts';
import {unreachable} from '../test/helpers/unreachable.ts';
import {withSwitchHold} from './agent-switch-hold.ts';
import type {AgentState} from './agent-state.ts';
import type {PendingPrompt} from './pending-prompt.ts';
import type {
	EnsureOutcome,
	StartPolicy,
	TerminalRuntime,
} from './backend-port.ts';
import {
	describeOutcome,
	judgeTakeUp,
	startAttempts,
	stintsOf,
	type AgentSwitch,
	type StartAttempt,
	type Stint,
	type SwitchOutcome,
	type TakeUpSeen,
} from './agent-switch.ts';
import {
	runAgentSwitch,
	type OldAgent,
	type SwitchRunDeps,
	type SwitchStart,
} from './agent-switch-run.ts';

const CLAUDE = {agentProfile: 'opus', cli: 'claude'} as const;
const CODEX = {agentProfile: 'sol', cli: 'codex'} as const;

function row(patch: Partial<AgentSwitch> = {}): AgentSwitch {
	return {
		id: 'one',
		key: 'STA-1',
		from: {...CLAUDE, sessionId: 'claude-1'},
		to: CODEX,
		requestedBy: null,
		note: null,
		interrupt: false,
		reopen: false,
		startedAt: '2026-01-01T10:00:00.000Z',
		runner: null,
		phase: 'ending',
		outcome: null,
		takeUp: null,
		...patch,
	};
}

const stint = (
	agent: typeof CLAUDE | typeof CODEX,
	sessionId: string | null,
	ended: string,
): Stint => ({
	from: {...agent, sessionId},
	begun: null,
	ended,
	note: null,
});

test('a switch that did not hold leaves the work with the agent before it', () => {
	const back = row({
		id: 'back',
		outcome: {kind: 'went-back', reason: 'it did not start'},
	});
	const held = row({
		id: 'held',
		startedAt: '2026-01-01T11:00:00.000Z',
		outcome: {kind: 'taken-up'},
	});
	const now = row({
		id: 'now',
		from: {...CODEX, sessionId: 'codex-1'},
		to: CLAUDE,
		startedAt: '2026-01-01T12:00:00.000Z',
	});
	expect(
		stintsOf([back, held], now).map(({from, begun, ended}) => [
			from.agentProfile,
			begun,
			ended,
		]),
	).toEqual([
		['opus', null, '2026-01-01T11:00:00.000Z'],
		['sol', '2026-01-01T11:00:00.000Z', '2026-01-01T12:00:00.000Z'],
	]);
});

test('the same CLI goes on with a copy of the conversation only where both profiles can read it', () => {
	const stints = [stint(CLAUDE, 'claude-1', 'T1')];
	const to = {agentProfile: 'sonnet', cli: 'claude'} as const;
	expect(startAttempts(stints, to, true)).toEqual([
		{kind: 'copy', sessionId: 'claude-1'},
		{kind: 'new'},
	]);
	expect(startAttempts(stints, to, false)).toEqual([{kind: 'new'}]);
	expect(startAttempts([stint(CLAUDE, null, 'T1')], to, true)).toEqual([
		{kind: 'new'},
	]);
});

test("switching back resumes the agent's own conversation, told what happened since it left", () => {
	expect(
		startAttempts(
			[stint(CLAUDE, 'claude-1', 'T1'), stint(CODEX, 'codex-1', 'T2')],
			CLAUDE,
			false,
		),
	).toEqual([
		{kind: 'resume', sessionId: 'claude-1', since: 'T1'},
		{kind: 'new'},
	]);
});

const seen = (patch: Partial<TakeUpSeen>): TakeUpSeen => ({
	accepted: false,
	state: 'working',
	inStateMs: 0,
	sinceStartMs: 0,
	activeMs: 0,
	ran: true,
	reminded: false,
	...patch,
});

test('only the record of the new agent counts as taking the work up', () => {
	const hour = 3_600_000;
	expect(judgeTakeUp(seen({accepted: true, state: 'exited'})).kind).toBe(
		'taken-up',
	);
	// It waits for the chef's answer, however long that takes.
	expect(judgeTakeUp(seen({state: 'question', inStateMs: hour})).kind).toBe(
		'wait',
	);
	expect(judgeTakeUp(seen({state: 'idle', inStateMs: hour})).kind).toBe(
		'remind',
	);
	expect(
		judgeTakeUp(seen({state: 'idle', inStateMs: hour, reminded: true})).kind,
	).toBe('given-up');
	expect(judgeTakeUp(seen({state: 'working', activeMs: hour})).kind).toBe(
		'given-up',
	);
	expect(judgeTakeUp(seen({state: 'exited', ran: false})).kind).toBe('wait');
	expect(judgeTakeUp(seen({state: 'exited', ran: true})).kind).toBe('given-up');
});

/** What an agent does once it runs: its state so many ms after its start. */
type Behaviour = (ms: number, world: World) => AgentState;

/** A space with one agent slot, on a clock that waiting moves. */
class World {
	ms = Date.parse('2026-01-01T10:00:00.000Z');
	open = true;
	agent: {start: SwitchStart; at: number} | null = null;
	oldState: AgentState = 'idle';
	oldPrompt: PendingPrompt | null = null;
	readonly starts: SwitchStart[] = [];
	readonly handoffs: StartAttempt[] = [];
	readonly reminders: number[] = [];
	restored = 0;
	worked = false;
	old: OldAgent = {stopped: {kind: 'idle'}, draft: null, queued: []};

	constructor(
		readonly behaviours: Record<string, Behaviour>,
		readonly overrides: Partial<SwitchRunDeps> = {},
	) {
		this.agent = {
			start: {agentProfile: 'old', conversation: {kind: 'new'}, prompt: null},
			at: this.ms,
		};
	}

	accept!: () => Promise<void>;

	async run(request: AgentSwitch): Promise<SwitchOutcome> {
		const {daos} = await testState({repo: 'repo'});
		const switches = daos.agentSwitches;
		await switches.begin(request);
		let pending: Promise<unknown> | null = null;
		this.accept = async () => {
			pending ??= switches.accept(request.id, {
				task: 't',
				nextStep: 'n',
				decisions: [],
			});
			await pending;
		};

		const outcome = await runAgentSwitch(request.id, {
			switches,
			sharesHome: false,
			now: () => new Date(this.ms),
			waitForChange: async ms => {
				this.ms += ms;
			},
			spaceOpen: () => this.open,
			readState: async () => {
				const {agent} = this;
				const state = !agent
					? 'no_session'
					: agent.start.agentProfile === 'old'
						? this.oldState
						: this.behaviours[agent.start.agentProfile]!(
								this.ms - agent.at,
								this,
							);
				if (pending) await pending;
				return {
					kind: 'report',
					report: {...reportOf('STA-1', '', state), prompt: this.oldPrompt},
				};
			},
			describeOld: () => this.old,
			withLimit: async read => read,
			writeHandoff: async (_stints, _old, attempt) => {
				this.handoffs.push(attempt);
			},
			endAgent: async () => {
				this.agent = null;
				return {kind: 'killed'};
			},
			start: async start => {
				this.starts.push(start);
				this.agent = {start, at: this.ms};
				return {kind: 'started'};
			},
			restoreRecords: async () => {
				this.restored++;
			},
			markWorktree: async () => 'mark',
			didWork: async () => this.worked,
			goesOnAfterLimit: () => false,
			remind: async () => {
				this.reminders.push(this.ms);
			},
			takenUp: async () => undefined,
			...this.overrides,
		});
		expect(switches.get(request.id)?.outcome).toEqual(outcome);
		return outcome;
	}
}

const idle: Behaviour = () => 'idle';
const accepts: Behaviour = (ms, world) => {
	if (ms >= 4000) void world.accept();
	return 'working';
};

test('the new agent gets the handoff and the switch holds once it records the take-up', async () => {
	const world = new World({sol: accepts});
	expect(await world.run(row())).toEqual({kind: 'taken-up'});
	expect(world.starts).toEqual([
		{
			agentProfile: 'sol',
			conversation: {kind: 'new'},
			prompt: {kind: 'handoff'},
		},
	]);
	expect(world.restored).toBe(0);
});

test('a space closed before its new agent took the handoff up opens on the old one again', async () => {
	const world = new World(
		{
			sol(ms, space) {
				if (ms > 0) space.open = false;
				return space.open ? 'working' : 'no_session';
			},
		},
		{sharesHome: true},
	);
	// Two ways to start it, so the close comes before the last one was tried.
	const outcome = await world.run(
		row({
			to: {...CODEX},
			from: {...CODEX, agentProfile: 'terra', sessionId: 'a'},
		}),
	);
	expect(outcome).toMatchObject({kind: 'stopped'});
	expect(world.starts).toHaveLength(1);
	expect(world.restored).toBe(1);
});

test('an agent that goes on while its limit is looked up is not ended, at a prompt or not', async () => {
	for (const state of ['working', 'permission', 'question'] as const) {
		const world: World = new World(
			{sol: accepts},
			{
				async withLimit(read) {
					world.oldState = state;
					return read;
				},
			},
		);
		expect(await world.run(row())).toMatchObject({kind: 'nothing-changed'});
		expect(world.agent?.start.agentProfile).toBe('old');
		expect(world.starts).toEqual([]);
	}
});

test('an agent at a prompt since before the switch is switched, and one at another prompt is not', async () => {
	const asking = (command: string): PendingPrompt => ({
		kind: 'approval',
		source: {kind: 'screen', because: 'no daemon'},
		tool: 'Bash',
		subagent: null,
		description: '',
		action: {kind: 'command', command, cwd: null, joined: null},
	});
	for (const [next, kind] of [
		['rm -rf dist', 'taken-up'],
		['rm -rf src', 'nothing-changed'],
	] as const) {
		const world: World = new World(
			{sol: accepts},
			{
				async withLimit(read) {
					world.oldPrompt = asking(next);
					return read;
				},
			},
		);
		world.oldState = 'permission';
		world.oldPrompt = asking('rm -rf dist');
		expect(await world.run(row())).toMatchObject({kind});
	}
});

test('an agent interrupted after its limit was looked up comes back told so, not as limited', async () => {
	const limited: OldAgent = {
		stopped: {kind: 'usage-limit', resetsAt: null},
		draft: null,
		queued: [],
	};
	const world: World = new World(
		{sol: () => 'exited', opus: idle},
		{
			describeOld: read =>
				read.kind === 'report' && read.report.state === 'working'
					? {...limited, stopped: {kind: 'interrupted'}}
					: limited,
			async withLimit(read) {
				world.oldState = 'working';
				return read;
			},
		},
	);
	world.oldState = 'usage_limit';
	const outcome = await world.run(row({interrupt: true}));
	expect(outcome.kind).toBe('went-back');
	expect(outcome).not.toHaveProperty('atLimit');
	expect(world.starts.at(-1)!.prompt).not.toBeNull();
});

test('an agent that never takes the handoff up is reminded once, ended, and the old one resumed', async () => {
	const world = new World({sol: idle, opus: idle});
	expect(await world.run(row())).toMatchObject({kind: 'went-back'});
	expect(world.reminders).toHaveLength(1);
	expect(world.restored).toBe(1);
	expect(world.starts.at(-1)).toMatchObject({
		agentProfile: 'opus',
		conversation: {kind: 'resume', sessionId: 'claude-1'},
		// It was idle, so it comes back as it was.
		prompt: null,
	});
});

test('the old agent is told what went with its session when it comes back', async () => {
	const world = new World({sol: () => 'exited', opus: idle});
	world.oldState = 'question';
	world.old = {
		stopped: {kind: 'question', questions: []},
		draft: null,
		queued: ['use the blue one'],
	};
	expect(await world.run(row())).toMatchObject({kind: 'went-back'});
	const {prompt} = world.starts.at(-1)!;
	expect(prompt?.kind === 'text' && prompt.text).toContain('ask it again');
	expect(prompt?.kind === 'text' && prompt.text).toContain('use the blue one');
});

test('an old agent that comes back to its usage limit says so unless a job goes on for it', async () => {
	const back = async (goesOn: boolean) => {
		const world = new World(
			{sol: () => 'exited', opus: () => 'usage_limit'},
			{goesOnAfterLimit: () => goesOn},
		);
		world.old = {
			...world.old,
			stopped: {kind: 'usage-limit', resetsAt: null},
		};
		return describeOutcome(row(), await world.run(row()));
	};

	expect(await back(false)).toContain('no after_limit job is set');
	expect(await back(true)).not.toContain('after_limit');
});

test('a new agent that did work without confirming keeps the space', async () => {
	const world = new World({sol: idle});
	world.worked = true;
	expect(await world.run(row())).toMatchObject({kind: 'left-running'});
	expect(world.agent?.start.agentProfile).toBe('sol');
});

test('a new agent that worked and then ended leaves the space without one, and says so', async () => {
	const world = new World({sol: ms => (ms < 4000 ? 'working' : 'exited')});
	world.worked = true;
	expect(await world.run(row())).toMatchObject({
		kind: 'stopped',
		reason: expect.stringContaining('after it had done work'),
	});
	expect(world.starts).toHaveLength(1);
});

test('a start that throws is followed by the next way to start, and then by the old agent', async () => {
	const world = new World(
		{sol: idle, opus: idle},
		{
			async start(start) {
				world.starts.push(start);
				if (start.agentProfile === 'sol') throw new Error('no resume_args');
				world.agent = {start, at: world.ms};
				return {kind: 'started'};
			},
		},
	);
	expect(await world.run(row())).toMatchObject({
		kind: 'went-back',
		reason: expect.stringContaining('no resume_args'),
	});
});

test('a space opened for the new agent gets the old one when it does not take over', async () => {
	const world = new World({sol: idle, opus: idle});
	world.oldState = 'no_session';
	world.old = {...world.old, stopped: {kind: 'not-running'}};
	expect(await world.run(row({reopen: true}))).toMatchObject({
		kind: 'went-back',
	});
	expect(world.agent?.start.agentProfile).toBe('opus');

	const ended = new World({sol: idle});
	ended.oldState = 'exited';
	ended.old = {...ended.old, stopped: {kind: 'not-running'}};
	expect(await ended.run(row())).toMatchObject({kind: 'nothing-changed'});
	expect(ended.agent).toBeNull();
});

test('an agent given work while its handoff was built keeps it', async () => {
	const world = new World(
		{sol: accepts},
		{
			async writeHandoff() {
				world.oldState = 'working';
			},
		},
	);
	expect(await world.run(row())).toMatchObject({kind: 'nothing-changed'});
	expect(world.agent?.start.agentProfile).toBe('old');
});

test("messages taken out of the CLI's queue reach the old agent when ending it failed", async () => {
	const world = new World(
		{opus: idle},
		{
			async endAgent() {
				world.agent = null;
				return {
					kind: 'failed',
					reason: 'the daemon went away',
					queued: ['then rebase'],
				};
			},
		},
	);
	expect(await world.run(row())).toMatchObject({kind: 'went-back'});
	expect(world.starts.at(-1)?.prompt).toMatchObject({
		text: expect.stringContaining('then rebase'),
	});
});

test('an agent that was given up on can no longer take the handoff up', async () => {
	const {daos} = await testState({repo: 'repo'});
	const {agentSwitches} = daos;
	const takeUp = {task: 't', nextStep: 'n', decisions: []};
	await agentSwitches.begin(row());
	await agentSwitches.update('one', {phase: 'awaiting'});
	expect(await agentSwitches.giveUp('one')).toBe(true);
	expect(await agentSwitches.accept('one', takeUp)).toBe(false);
	expect(agentSwitches.get('one')?.takeUp).toBeNull();

	await agentSwitches.update('one', {phase: 'awaiting'});
	expect(await agentSwitches.accept('one', takeUp)).toBe(true);
	expect(await agentSwitches.giveUp('one')).toBe(false);
});

test('a switch that is over keeps its outcome, and its handoff can no longer be taken up', async () => {
	const {daos} = await testState({repo: 'repo'});
	const {agentSwitches} = daos;
	await agentSwitches.begin(row());
	await agentSwitches.update('one', {
		phase: 'awaiting',
		runner: {pid: process.pid, started: 'another process with this pid'},
	});
	// The next switch ends the one whose process died.
	await agentSwitches.begin(row({id: 'two'}));
	const over = agentSwitches.get('one')?.outcome;
	expect(over).toMatchObject({kind: 'stopped'});
	const takeUp = {task: 't', nextStep: 'n', decisions: []};
	expect(await agentSwitches.accept('one', takeUp)).toBe(false);
	await agentSwitches.finish('one', {kind: 'taken-up'});
	expect(agentSwitches.get('one')).toMatchObject({outcome: over, takeUp: null});
});

test('a copy that does not come up is followed by a start on the full handoff', async () => {
	const world = new World(
		{
			sonnet: (ms, world) =>
				world.agent!.start.conversation.kind === 'copy'
					? 'exited'
					: accepts(ms, world),
		},
		{sharesHome: true},
	);
	expect(
		await world.run(row({to: {agentProfile: 'sonnet', cli: 'claude'}})),
	).toEqual({kind: 'taken-up'});
	expect(world.starts.map(({conversation}) => conversation.kind)).toEqual([
		'copy',
		'new',
	]);
	expect(world.handoffs.at(-1)).toEqual({kind: 'new'});
});

test('an agent in the middle of a turn is left alone unless the switch may interrupt it', async () => {
	const world = new World({sol: accepts});
	world.oldState = 'working';
	expect(await world.run(row())).toMatchObject({kind: 'nothing-changed'});
	expect(world.agent?.start.agentProfile).toBe('old');

	const interrupting = new World({sol: accepts});
	interrupting.oldState = 'working';
	expect(await interrupting.run(row({interrupt: true}))).toEqual({
		kind: 'taken-up',
	});
});

test('a handoff that cannot be built costs the old agent nothing', async () => {
	const world = new World(
		{sol: accepts},
		{
			async writeHandoff() {
				throw new Error('disk full');
			},
		},
	);
	expect(await world.run(row())).toMatchObject({
		kind: 'nothing-changed',
		reason: expect.stringContaining('disk full'),
	});
	expect(world.agent?.start.agentProfile).toBe('old');
});

test('a space closed while it switches starts nothing more', async () => {
	const world = new World({
		sol(_ms, world) {
			world.open = false;
			return 'exited';
		},
	});
	expect(await world.run(row())).toMatchObject({kind: 'stopped'});
	expect(world.starts).toHaveLength(1);

	const starting = new World(
		{sol: accepts},
		{
			async start(start) {
				starting.agent = {start, at: starting.ms};
				starting.open = false;
				return {kind: 'started'};
			},
		},
	);
	expect(await starting.run(row())).toMatchObject({kind: 'stopped'});
	expect(starting.agent).toBeNull();

	const returning = new World(
		{},
		{
			async start(start) {
				if (start.agentProfile === 'sol') throw new Error('no such file');
				returning.agent = {start, at: returning.ms};
				returning.open = false;
				return {kind: 'started'};
			},
		},
	);
	expect(await returning.run(row())).toEqual({
		kind: 'stopped',
		reason: 'the space was closed',
	});
	expect(returning.agent).toBeNull();

	const closedLater = new World(
		{
			sol: () => 'exited',
			opus(ms, world) {
				if (ms > 0) world.open = false;
				return 'exited';
			},
		},
		{sharesHome: false},
	);
	expect(await closedLater.run(row())).toEqual({
		kind: 'stopped',
		reason: 'the space was closed',
	});
});

test('one switch of a space runs at a time, and one whose process died is over', async () => {
	let now = new Date('2026-01-01T10:00:00.000Z');
	const {daos} = await testState({repo: 'repo', clock: () => now});
	const {agentSwitches} = daos;
	expect(await agentSwitches.begin(row())).toEqual({kind: 'begun'});
	expect(await agentSwitches.begin(row({id: 'two'}))).toEqual({
		kind: 'under-way',
		id: 'one',
	});
	await agentSwitches.update('one', {
		phase: 'awaiting',
		runner: {pid: process.pid, started: 'another process with this pid'},
	});
	expect(await agentSwitches.underWay('STA-1')).toBeNull();
	now = new Date('2026-01-01T10:05:00.000Z');
	expect(
		await agentSwitches.begin(row({id: 'two', startedAt: now.toISOString()})),
	).toEqual({kind: 'begun'});
	expect(agentSwitches.get('one')?.outcome?.kind).toBe('stopped');
	expect(await agentSwitches.underWay('STA-1')).toMatchObject({id: 'two'});
});

test('whoever watches the switches hears when a space has its new agent, and when one is over', async () => {
	const {daos} = await testState({repo: 'repo'});
	const {agentSwitches} = daos;
	await agentSwitches.begin(row());
	const heard: string[] = [];
	const stop = agentSwitches.watchStarted(key => heard.push(key));
	const told = async (count: number) => {
		const deadline = Date.now() + 5000;
		while (heard.length < count && Date.now() < deadline) await Bun.sleep(10);
		expect(heard).toHaveLength(count);
	};

	await agentSwitches.update('one', {phase: 'starting'});
	await agentSwitches.update('one', {phase: 'awaiting'});
	await told(1);
	await agentSwitches.finish('one', {kind: 'stopped', reason: 'done'});
	await told(2);
	stop();
	expect(heard).toEqual(['STA-1', 'STA-1']);
});

test('while a space switches, only the switch starts its agent', async () => {
	let moving = false;
	const asked: StartPolicy[] = [];
	const runtime = withSwitchHold(
		{
			async ensureAgent(_space: unknown, start: StartPolicy) {
				asked.push(start);
				if (start.kind === 'start') await start.prepare();
				return {kind: 'started'} as unknown as EnsureOutcome;
			},
		} as unknown as TerminalRuntime,
		{underWay: async () => (moving ? row() : null)},
	);
	const space = {repo: 'repo', key: 'STA-1'};
	const start = (prepare: () => unknown, forSwitch?: true) =>
		({
			kind: 'start',
			prepare,
			...(forSwitch && {forSwitch}),
		}) as unknown as StartPolicy;

	await runtime.ensureAgent(
		space,
		start(() => ({kind: 'ready'})),
	);
	expect(asked.pop()?.kind).toBe('start');

	moving = true;
	await runtime.ensureAgent(
		space,
		start(() => unreachable('nothing is prepared')),
	);
	expect(asked.pop()?.kind).not.toBe('start');
	await runtime.ensureAgent(
		space,
		start(() => ({kind: 'ready'}), true),
	);
	expect(asked.pop()?.kind).toBe('start');

	// It began while the launch was being prepared.
	moving = false;
	await runtime.ensureAgent(
		space,
		start(() => {
			moving = true;
			return {kind: 'ready'};
		}),
	);
	const last = asked.pop();
	expect(last?.kind === 'start' && (await last.prepare())).toMatchObject({
		kind: 'failed',
	});
});
