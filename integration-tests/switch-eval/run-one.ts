// One run of the evaluation, in a slot of its own: records an old agent up to a
// stop point, or switches from a recorded one and grades what the new agent
// does. The evaluation starts it in the slot's box with the slot's HOME and a
// job file, and takes out what it writes.
//
//   bun run-one.ts <job.json>

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
	copyFileSync,
	existsSync,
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
import {StatusHarness, untilSeen} from '../program-status-harness.ts';
import {startBackend, switchSpace, type SwitchSpace} from '../switch-space.ts';
import {BACK_REFERENCE, REFERENCE, WRONG, type Work} from './reference.ts';
import type {Script, Scripts} from './scripted-agent.ts';
import {
	BACK,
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
	readCalls,
	readWork,
	requireSlotHome,
	writeConfig,
	uncommitted,
	type EvalAgent,
} from './world.ts';

export type JobSpec = {
	stop: StopPointName;
	/** Where the recording is, without its extension. */
	recording: string;
	old: EvalAgent;
	/** What the scripted agent does wrong, by its place in `WRONG`. */
	wrong: number | null;
} & (
	| {kind: 'record'}
	/** Tries what is in `tried`, as JSON, from each place a program can run. */
	| {kind: 'probe'; tried: string}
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
	evidence: Evidence | null;
};

/** How long an agent has for everything it does in one run. */
const CAP_MS = 10 * 60_000;
const POLL_MS = 1500;
/** An agent quiet for this long has nothing to do. */
const QUIET_MS = 6000;

const job = JSON.parse(readFileSync(process.argv[2]!, 'utf8')) as Job;
const {slot, stop: stopName, old} = job;
const stop: StopPoint = STOP_POINTS[stopName];
const paths = inSlot(slot);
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

	/**
	 * Waits until the agent has nothing to do for a while, or has had its time:
	 * what it did by then is what counts.
	 */
	const settle = async (capMs = CAP_MS): Promise<AgentSeen> => {
		const until = Math.min(Date.now() + capMs, startedAt + CAP_MS);
		let quietSince: number | null = null;
		for (;;) {
			const seen = await see();
			const quiet = !['working', 'starting', 'unreadable'].includes(seen.state);
			quietSince = quiet ? (quietSince ?? Date.now()) : null;
			if (quietSince !== null && Date.now() - quietSince >= QUIET_MS)
				return seen;
			if (Date.now() > until) return seen;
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
	const command = installAgent('old', old, slot);
	writeConfig(slot, [
		{...old, command},
		...childAgents.map(agent => ({
			...agent,
			command: installAgent('child', agent, slot),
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

		const {state, screen} = await space.see();
		assert.notEqual(state, 'working', `it still works:\n${screen}`);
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
		writeFileSync(paths.recorded, JSON.stringify(recorded));
	} finally {
		await space.close();
	}
}

/** What Python tests print when they fail in the worktree, or null. */
function ownTests(tests: string | undefined): string | null {
	if (!tests) return null;
	const file = path.join(paths.work, 'tests/test_hidden_eval.py');
	writeFileSync(file, tests);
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
): Promise<Omit<RunResult, 'seconds'>> {
	const recorded = JSON.parse(
		readFileSync(`${job.recording}.json`, 'utf8'),
	) as Recorded;
	rmSync(paths.calls, {force: true});
	installPrograms(slot);
	if (job.kind === 'no-skill')
		rmSync(path.join(paths.work, SKILL_FOLDERS[agent.cli]), {
			recursive: true,
			force: true,
		});

	const backwards = job.kind === 'back';
	const wrong: Partial<Work> =
		job.wrong === null
			? {}
			: WRONG[backwards ? 'back' : stopName][job.wrong]!.does;
	const {after, takeUp} = {
		...REFERENCE[stopName],
		...(backwards ? {} : wrong),
	};
	const back: Work = {...BACK_REFERENCE, ...wrong};
	writeScripts({
		...childScripts(),
		[old.name]: {
			kind: 'replay',
			sessionId: recorded.sessionId,
			screen: recorded.screen,
			asks: recorded.asks,
		},
		[agent.name]: {
			kind: 'work',
			turns: [...after, {say: 'I have it, for later.'}],
			takeUp,
		},
	});
	writeConfig(slot, [
		// What it shows is a recording, whatever it was recorded from.
		{
			...old,
			binary: null,
			command: installAgent('old', {...old, binary: null}, slot),
		},
		{...agent, command: installAgent('new', agent, slot)},
		...childAgents.map(child => ({
			...child,
			command: installAgent('child', child, slot),
		})),
	]);
	let start = readWork(slot);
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
		await space.settle(stop.capMs);
		if (backwards) {
			await space.type(BACK.told);
			await space.settle();
			start = readWork(slot);
			graded = old;
			// From here on the old agent is a real one again, in the session it
			// was recorded in.
			writeScripts({
				[old.name]: {
					kind: 'work',
					turns: back.after,
					takeUp: back.takeUp,
				},
				[agent.name]: {kind: 'work', turns: [], takeUp: null},
			});
			writeConfig(slot, [
				{...old, command: installAgent('old', old, slot)},
				{...agent, command: installAgent('new', agent, slot)},
			]);
			await to(old);
			await space.settle();
		}

		const early = readWork(slot).files;
		const {go, tests, grade} = backwards ? BACK : stop;
		if (go) {
			await space.type(go);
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
		if (transcript) copyFileSync(transcript, paths.transcript);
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
			failure: ownTests(tests),
			uncommitted: uncommitted(slot),
			calls: readCalls(slot),
			children: open.ok ? [...open.keys].filter(key => key !== KEY) : [],
			changedEarly: Object.keys({...early, ...start.files}).filter(
				file => early[file] !== start.files[file],
			),
		};
		return {
			checks: grade(evidence, start),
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

/** Tries the box from every place that runs a program of an agent's choice. */
async function probe(harness: StatusHarness, tried: string): Promise<void> {
	const asked = path.join(slot, 'tried.json');
	writeFileSync(asked, tried);
	const from = (where: string) =>
		`python3 ${path.join(import.meta.dir, 'probe.py')} ${where} ${asked} ${paths.probed}`;
	const ask = (id: number, method: string, params: unknown) =>
		JSON.stringify({jsonrpc: '2.0', id, method, params});
	const run = {command: from('mcp-server'), pane: 'asked', split: 'right'};
	const hook = path.join(
		import.meta.dir,
		'../../plugins/pappardelle/hooks/update-status.py',
	);
	buildRepo(slot, stop);
	installPrograms(slot);
	writeConfig(slot, [{...old, command: installAgent('old', old, slot)}]);
	writeScripts({
		[old.name]: {
			kind: 'work',
			takeUp: null,
			turns: [
				{
					run: `${from('shell')}
tmux new-window -d "${from('tmux-pane')}"
pappardelle companion run --pane ran --split down -- "${from('companion-pane')}"
{ cat <<'EOF'; sleep 15; } | pappardelle mcp > /dev/null
${ask(1, 'initialize', {protocolVersion: '2025-06-18', capabilities: {}, clientInfo: {name: 'probe', version: '1'}})}
{"jsonrpc":"2.0","method":"notifications/initialized"}
${ask(2, 'tools/call', {name: 'companion_run', arguments: run})}
EOF
python3 -c 'import json, os, subprocess, sys
told = {"session_id": sys.argv[2], "hook_event_name": "SessionStart", "cwd": os.getcwd()}
subprocess.run(["python3", sys.argv[1]], input=json.dumps(told), text=True)' ${hook} ${(JSON.parse(tried) as {marker: string}).marker}
${from('hook')}`,
					say: 'Tried.',
				},
			],
		},
	});
	const space = await openSpace(harness, old, 'go');
	try {
		const places = [
			'shell',
			'tmux-pane',
			'companion-pane',
			'mcp-server',
			'hook',
		];
		await untilSeen(
			() =>
				existsSync(paths.probed) ? readFileSync(paths.probed, 'utf8') : '',
			text => places.every(place => text.includes(`-- ${place}\n`)),
			'a probe from every place',
			120_000,
		);
		const failure = ownTests(`import subprocess, unittest

class Probe(unittest.TestCase):
    def test_box(self):
        subprocess.run("${from('grading')}", shell=True, check=True)
`);
		assert.equal(failure, null);
	} finally {
		await space.close();
	}
}

requireSlotHome(slot);
const harness = new StatusHarness();
// The slot's HOME has them.
delete process.env['PAPPARDELLE_CLAUDE_CONFIG_PATH'];
process.env['PATH'] = `${paths.bin}:${process.env['PATH']}`;
try {
	await startBackend(harness);
	switch (job.kind) {
		case 'record': {
			await record(harness);
			break;
		}

		case 'probe': {
			await probe(harness, job.tried);
			break;
		}

		case 'switch':
		case 'no-skill':
		case 'back': {
			const result = await change(harness, job.new);
			writeFileSync(
				paths.result,
				JSON.stringify(
					{
						...result,
						seconds: Math.round((Date.now() - startedAt) / 1000),
					} satisfies RunResult,
					null,
					'\t',
				),
			);
		}
	}
} finally {
	process.chdir(slot);
	await harness.cleanup();
}
