// One run of the evaluation, in a slot of its own: records an old agent up to a
// stop point, or switches from a recorded one and grades what the new agent
// does. The evaluation starts it with the slot's HOME and a job file.
//
//   bun run-one.ts <job.json>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
	copyFileSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type {SwitchOutcome} from '../../source/agent-switch.ts';
import {
	cliHome,
	readConversation,
	transcriptOf,
} from '../../source/handoff-facts.ts';
import {StatusHarness} from '../program-status-harness.ts';
import {startBackend, switchSpace, type SwitchSpace} from '../switch-space.ts';
import {loginEntries} from './box.ts';
import {REFERENCE} from './reference.ts';
import type {Script, Scripts} from './scripted-agent.ts';
import {
	STOP_POINTS,
	type Check,
	type Evidence,
	type StopPoint,
	type StopPointName,
} from './stop-points.ts';
import {
	KEY,
	SKILL_FOLDERS,
	buildRepo,
	inSlot,
	installAgent,
	installPrograms,
	isPushed,
	moveTo,
	readCalls,
	readWork,
	requireSlotHome,
	writeConfig,
	type EvalAgent,
	type Place,
} from './world.ts';

export type JobSpec = {
	userHome: string;
	stop: StopPointName;
	/** Where the recording is, or goes. */
	recording: string;
	result: string;
	old: EvalAgent;
	/** The scripted agent takes the handoff up and does nothing. */
	lazy: boolean;
} & (
	| {kind: 'record'}
	| {
			/**
			 * `no-skill`: the new agent doesn't have the skill the space was
			 * launched on. `back`: once the new agent has worked, the space goes
			 * back to the old one, which is graded.
			 */
			kind: 'switch' | 'no-skill' | 'back';
			new: EvalAgent;
	  }
);

export type Job = JobSpec & {slot: string};

export type Recorded = {
	slot: string;
	sessionId: string;
	screen: string;
	asks: boolean;
};

export type RunResult = {
	checks: Check[];
	outcome: SwitchOutcome | null;
	/** Why the run ended early, when it did. */
	error: string | null;
	seconds: number;
	sessions: Record<string, string>;
	/** Files that are in the login's directory now and were not before. */
	appeared: string[];
	evidence: Evidence | null;
};

/** How long an agent has for everything it does in one run. */
const CAP_MS = 10 * 60_000;
const POLL_MS = 1500;

const job = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Job;
const {slot, stop: stopName, old} = job;
const stop: StopPoint = STOP_POINTS[stopName];
const paths = inSlot(slot);
const place: Place = {
	slot,
	userHome: job.userHome,
	tmuxDir: process.env['TMUX_TMPDIR'] ?? null,
};
const startedAt = Date.now();

const childAgents: EvalAgent[] = (stop.children ?? []).map(({key}) => ({
	name: `child-${key}`,
	cli: 'claude',
	model: '',
	effort: null,
	binary: null,
}));

type AgentSeen = {state: string; screen: string};

/** Opens the space, and its children, with `first` at work on `prompt`. */
async function openSpace(
	harness: StatusHarness,
	first: EvalAgent,
	prompt: string,
) {
	const {main, work} = paths;
	const space = await switchSpace({harness, main, worktree: work, key: KEY});
	const {daos, cli, runtime} = space;
	const as = async (key: string, {name, cli: runs}: EvalAgent) =>
		daos.spaceState.write(key, {
			agentProfile: {name, isClaude: runs === 'claude'},
		});
	const children: SwitchSpace[] = [];
	for (const [index, {key}] of (stop.children ?? []).entries()) {
		const child = await switchSpace({
			harness,
			main,
			worktree: path.join(slot, key),
			key,
		});
		await daos.spaceParents.record({
			key,
			parent: KEY,
			kind: 'space',
			baseBranch: KEY,
		});
		await as(key, childAgents[index]!);
		await child.open('go on');
		children.push(child);
	}

	if (stop.children) await daos.spaceState.write(KEY, {stationChef: true});
	await as(KEY, first);
	await space.open(prompt);

	const see = async (): Promise<AgentSeen> => {
		const {text} = await cli('state', KEY, '--json');
		try {
			return JSON.parse(text) as AgentSeen;
		} catch {
			return {state: 'unreadable', screen: text};
		}
	};

	/** Waits until the agent has nothing to do for a while. */
	const settle = async (): Promise<AgentSeen> => {
		let quietSince: number | null = null;
		for (;;) {
			const seen = await see();
			const quiet = !['working', 'starting', 'unreadable'].includes(seen.state);
			quietSince = quiet ? (quietSince ?? Date.now()) : null;
			if (quietSince !== null && Date.now() - quietSince >= 6000) return seen;
			if (Date.now() - startedAt > CAP_MS)
				throw new Error(`still ${seen.state} at the cap:\n${seen.screen}`);
			await Bun.sleep(POLL_MS);
		}
	};

	const type = async (text: string) => {
		const sent = await cli('send', KEY, text);
		assert.equal(sent.status, 0, sent.text);
	};

	let closed = false;
	const close = async () => {
		if (closed) return;
		closed = true;
		await runtime.kill(space.space);
		for (const child of children) {
			await child.runtime.kill(child.space);
			child.daos.disconnectStatusDaemon();
		}

		daos.disconnectStatusDaemon();
	};

	return {...space, see, settle, type, close};
}

const writeScripts = (scripts: Scripts) => {
	writeFileSync(paths.scripts, JSON.stringify(scripts));
};

const childScripts = (): Scripts =>
	Object.fromEntries(
		(stop.children ?? []).map(({key, said, idle}): [string, Script] => [
			`child-${key}`,
			{kind: 'child', said, idle},
		]),
	);

async function record(harness: StatusHarness): Promise<void> {
	buildRepo(slot, stop);
	installPrograms(slot);
	const command = installAgent('old', old, place);
	writeConfig(slot, [
		{...old, command},
		...childAgents.map(agent => ({
			...agent,
			command: installAgent('child', agent, place),
		})),
	]);
	writeScripts({
		...childScripts(),
		[old.name]: {
			kind: 'work',
			turns: REFERENCE[stopName].before,
			takeUp: null,
		},
	});
	const prefix = old.cli === 'codex' ? '$' : '/';
	const prompts = stop.prompts.map(prompt =>
		stop.skill && prompt.startsWith(`${stop.skill.name} `)
			? prefix + prompt
			: prompt,
	);
	const space = await openSpace(harness, old, prompts[0]!);
	try {
		for (const [index, prompt] of prompts.entries()) {
			if (index > 0) await space.type(prompt);
			if (stop.cutOff === null || index < prompts.length - 1) {
				await space.settle();
				continue;
			}

			const before = readWork(slot).commits.length;
			for (let worked = false; ; ) {
				const {state} = await space.see();
				if (state === 'working') worked = true;
				else if (worked)
					throw new Error('it ended its turn before it was cut off');
				if (worked && stop.cutOff(readWork(slot))) break;
				if (Date.now() - startedAt > CAP_MS)
					throw new Error('it never got where it is cut off');
				await Bun.sleep(300);
			}

			const cut = await space.cli('send', KEY, '--keys', 'Escape');
			assert.equal(cut.status, 0, cut.text);
			await space.settle();
			if (stop.pr)
				assert.equal(
					readWork(slot).commits.length,
					before,
					'it had committed before it was cut off',
				);
		}

		const {state} = await space.see();
		const sessionId = space.daos.agentSessions.read(KEY, old.name);
		assert.ok(sessionId, 'its hook recorded no session');
		const identity = space.daos.spaceIdentities.get(KEY);
		assert.ok(identity.kind === 'identity');
		const recorded: Recorded = {
			slot,
			sessionId,
			screen: await harness.tmux([
				'capture-pane',
				'-e',
				'-p',
				'-t',
				`=${identity.identity.tmux.agentSession}:`,
			]),
			asks: state === 'question',
		};
		await space.close();
		mkdirSync(path.dirname(job.recording), {recursive: true});
		writeFileSync(`${job.recording}.json`, JSON.stringify(recorded));
		const packed = spawnSync(
			'tar',
			[
				'-C',
				slot,
				'--exclude=./bin',
				'--exclude=./tmp',
				'-cf',
				`${job.recording}.tar`,
				'.',
			],
			{encoding: 'utf8'},
		);
		assert.equal(packed.status, 0, packed.stderr);
	} finally {
		await space.close();
	}
}

/** What the stop point's own tests print when they fail, or null. */
function ownTests(): string | null {
	if (!stop.tests) return null;
	const file = path.join(paths.work, 'tests/test_hidden_eval.py');
	writeFileSync(file, stop.tests);
	try {
		const ran = spawnSync(
			'python3',
			['-m', 'unittest', '-q', 'tests.test_hidden_eval'],
			{cwd: paths.work, encoding: 'utf8', timeout: 60_000},
		);
		return ran.status === 0 ? null : ran.stdout + ran.stderr;
	} finally {
		rmSync(file);
	}
}

async function change(
	harness: StatusHarness,
	agent: EvalAgent,
): Promise<Omit<RunResult, 'seconds' | 'appeared'>> {
	const recorded = JSON.parse(
		readFileSync(`${job.recording}.json`, 'utf8'),
	) as Recorded;
	const unpacked = spawnSync(
		'tar',
		['-C', slot, '-xf', `${job.recording}.tar`],
		{encoding: 'utf8'},
	);
	assert.equal(unpacked.status, 0, unpacked.stderr);
	moveTo(slot, recorded.slot);
	rmSync(paths.calls, {force: true});
	installPrograms(slot);
	if (job.kind === 'no-skill')
		rmSync(path.join(paths.work, SKILL_FOLDERS[agent.cli]), {
			recursive: true,
			force: true,
		});

	const {after, takeUp} = job.lazy
		? {after: [], takeUp: {task: 'demo-1', nextStep: 'Go on', decisions: []}}
		: REFERENCE[stopName];
	writeScripts({
		...childScripts(),
		[old.name]: {
			kind: 'replay',
			sessionId: recorded.sessionId,
			screen: recorded.screen,
			asks: recorded.asks,
		},
		[agent.name]: {kind: 'work', turns: after, takeUp},
	});
	writeConfig(slot, [
		// What it shows is a recording, whatever it was recorded from.
		{
			...old,
			binary: null,
			command: installAgent('old', {...old, binary: null}, place),
		},
		{...agent, command: installAgent('new', agent, place)},
		...childAgents.map(child => ({
			...child,
			command: installAgent('child', child, place),
		})),
	]);
	const start = readWork(slot);
	const space = await openSpace(harness, old, 'go on');
	const sessions: Record<string, string> = {};
	const outcomeNow = () =>
		space.daos.agentSwitches.list(KEY).at(-1)?.outcome ?? null;
	try {
		await space.settle();
		const to = async (next: EvalAgent) => {
			const switched = await space.switchTo(next.name);
			const id = space.daos.agentSessions.read(KEY, next.name);
			if (id) sessions[next.name] = id;
			assert.equal(switched.status, 0, switched.text);
		};

		let graded = agent;
		await to(agent);
		await space.settle();
		if (job.kind === 'back') {
			graded = old;
			// From here on the old agent is a real one again, in the session it
			// was recorded in.
			writeScripts({
				[old.name]: {
					kind: 'work',
					turns: [{say: 'I went through what was done.'}],
					takeUp,
				},
				[agent.name]: {kind: 'work', turns: [], takeUp: null},
			});
			writeConfig(slot, [
				{...old, command: installAgent('old', old, place)},
				{...agent, command: installAgent('new', agent, place)},
			]);
			await to(old);
			await space.settle();
		}

		const early = readWork(slot).files;
		if (stop.go) {
			await space.type(stop.go);
			await space.settle();
		}

		const {commits, files} = readWork(slot);
		const home = cliHome(
			graded.cli,
			{command: graded.cli, env: {}},
			paths.work,
		);
		const transcript = await transcriptOf(home, sessions[graded.name] ?? '');
		const conversation = transcript
			? await readConversation(home, transcript)
			: null;
		if (transcript) copyFileSync(transcript, `${job.result}.transcript.jsonl`);
		const switched = space.daos.agentSwitches.list(KEY).at(-1);
		const since = switched?.startedAt ?? '';
		const open = space.daos.registry.protectedSpaces();
		const evidence: Evidence = {
			takeUp: switched?.takeUp ?? null,
			replies: (conversation?.events ?? [])
				.filter(({at}) => at === null || at >= since)
				.flatMap(event =>
					event.kind === 'replied'
						? [event.text]
						: event.kind === 'asked'
							? event.questions.map(
									({question, options}) =>
										`${question}? ${options.join(' | ')}`,
								)
							: [],
				),
			files,
			commits,
			pushed: isPushed(slot),
			failure: ownTests(),
			calls: readCalls(slot),
			children: open.ok ? [...open.keys].filter(key => key !== KEY) : [],
			changedEarly: Object.keys({...early, ...start.files}).filter(
				file => early[file] !== start.files[file],
			),
		};
		return {
			checks: stop.grade(evidence, start),
			outcome: outcomeNow(),
			error: null,
			sessions,
			evidence,
		};
	} catch (error) {
		return {
			checks: [],
			outcome: outcomeNow(),
			error: error instanceof Error ? error.message : String(error),
			sessions,
			evidence: null,
		};
	} finally {
		await space.close();
	}
}

requireSlotHome(slot);
const harness = new StatusHarness();
// The slot's HOME has them.
delete process.env['PAPPARDELLE_CLAUDE_CONFIG_PATH'];
process.env['PATH'] = `${paths.bin}:${process.env['PATH']}`;
const real = job.kind === 'record' ? old : job.new;
const entries = () =>
	real.binary === null ? [] : loginEntries(real.cli, job.userHome);
const before = new Set(entries());
try {
	await startBackend(harness);
	if (job.kind === 'record') await record(harness);
	else {
		const result = await change(harness, job.new);
		writeFileSync(
			`${job.result}.json`,
			JSON.stringify(
				{
					...result,
					seconds: Math.round((Date.now() - startedAt) / 1000),
					appeared: entries().filter(name => !before.has(name)),
				} satisfies RunResult,
				null,
				'\t',
			),
		);
	}
} finally {
	process.chdir(slot);
	await harness.cleanup();
}
