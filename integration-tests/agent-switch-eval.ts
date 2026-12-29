// The evaluation of agent switches: does a new agent, on another CLI, go on
// with the work from its handoff alone? It records an agent at each of five
// stop points, switches from the recording in every direction, and grades what
// the new agent does.
//
//   bun integration-tests/agent-switch-eval.ts prove
//   bun integration-tests/agent-switch-eval.ts record|run --stub [name...]
//   bun integration-tests/agent-switch-eval.ts record|run --live [--tier=full] [name...]
//
// `--stub` plays every agent from a script and costs nothing; with `--wrong` the
// script is bad work, which the graders have to catch. `--live` runs the real
// CLIs on the logins of whoever runs it. Each run is in a box that has the
// logins it needs and nothing else of the user's (switch-eval/box.ts), which
// `prove` shows. It stops when an account it uses has less than a fifth of a
// quota left. Never in CI. A name is a part of a run's name, such as `planning`
// or `claude-codex`. A run that has passed is not run again.
//
// Linux only. Everything is under /var/tmp/pappardelle-eval-<uid>.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import type {HandoffCli} from '../source/handoff.ts';
import {loginDirectory, loginEntries} from './switch-eval/box.ts';
import {brigadeAgents, haveRoom, loginsLast} from './switch-eval/gates.ts';
import {prove} from './switch-eval/prove.ts';
import {WRONG} from './switch-eval/reference.ts';
import type {JobSpec, RunResult} from './switch-eval/run-one.ts';
import {emptySlot, runInBox, takeOut} from './switch-eval/slot.ts';
import {STOP_POINTS, type StopPointName} from './switch-eval/stop-points.ts';
import {inSlot, type EvalAgent} from './switch-eval/world.ts';

const {uid} = userInfo();
const ROOT = `/var/tmp/pappardelle-eval-${uid}`;
const REPEATS = 2;

const {values: flags, positionals} = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: {
		stub: {type: 'boolean'},
		wrong: {type: 'boolean', default: false},
		live: {type: 'boolean'},
		tier: {type: 'string', default: 'small'},
		slots: {type: 'string', default: '4'},
	},
});
const [verb, ...wanted] = positionals;
const CLIS = ['claude', 'codex', 'agy'] as const;

/** The agents of a tier, the second for a switch within one CLI. */
const TIERS: Record<string, Record<HandoffCli, [string, string]>> = {
	small: {
		claude: ['sonnet', 'haiku'],
		codex: ['terra', 'luna'],
		agy: ['helium', 'neon'],
	},
	full: {
		claude: ['opus', 'sonnet'],
		codex: ['sol', 'terra'],
		agy: ['neon', 'helium'],
	},
};

const binaryOf = (cli: HandoffCli): string => {
	const found = spawnSync('mise', ['which', cli], {encoding: 'utf8'});
	const file =
		found.status === 0
			? found.stdout.trim()
			: spawnSync('sh', ['-c', `command -v ${cli}`], {
					encoding: 'utf8',
				}).stdout.trim();
	assert.ok(file, `${cli} is not installed`);
	return realpathSync(file);
};

function agentsOf(
	tier: string,
): (cli: HandoffCli, second?: boolean) => EvalAgent {
	const names = TIERS[tier];
	assert.ok(names, `no tier ${tier}`);
	if (flags.stub)
		return (cli, second = false) => ({
			name: names[cli][second ? 1 : 0],
			cli,
			model: '',
			effort: null,
			binary: null,
		});
	const agents = brigadeAgents();
	return (cli, second = false) => {
		const name = names[cli][second ? 1 : 0];
		const route = agents
			.find(agent => agent.name === name)
			?.routes.find(({harness}) => harness === cli);
		assert.ok(route, `brigade has no ${name} on ${cli}`);
		return {
			name,
			cli,
			model: route.model,
			effort: route.efforts.includes('medium') ? 'medium' : null,
			binary: binaryOf(cli),
		};
	};
}

/** The accounts the runs use. */
const accountsUsed = (): ReadonlySet<string> =>
	new Set(
		brigadeAgents()
			.filter(({name}) =>
				[TIERS['small']!, TIERS[flags.tier]!]
					.flatMap(tier => Object.values(tier).flat())
					.includes(name),
			)
			.flatMap(({routes}) =>
				routes
					.filter(({harness}) => CLIS.includes(harness as HandoffCli))
					.map(({account}) => account),
			),
	);

type Named = {name: string; job: JobSpec};

const kindOf = flags.stub ? (flags.wrong ? 'wrong' : 'stub') : flags.tier;
const recordings = path.join(ROOT, 'recordings', flags.stub ? 'stub' : 'live');
const results = path.join(ROOT, 'results', kindOf);

function jobs(): Named[] {
	const agent = agentsOf(flags.tier);
	// Both tiers start from the small models' recordings.
	const recorded = agentsOf('small');
	const stops = Object.keys(STOP_POINTS) as StopPointName[];
	const base = (stop: StopPointName, cli: HandoffCli) => ({
		stop,
		old: recorded(cli),
		recording: path.join(recordings, `${stop}-${cli}`),
		wrong: null,
	});
	if (verb === 'record')
		return stops.flatMap(stop =>
			CLIS.map(cli => ({
				name: `${stop}-${cli}`,
				job: {...base(stop, cli), kind: 'record' as const},
			})),
		);

	if (flags.wrong)
		return Object.entries(WRONG).flatMap(([on, cases]) =>
			cases.map(({name}, wrong) => ({
				name: `${on}-${name}`,
				job: {
					...base(on === 'back' ? 'editing' : (on as StopPointName), 'claude'),
					kind: on === 'back' ? ('back' as const) : ('switch' as const),
					new: agent('codex'),
					wrong,
				},
			})),
		);

	const all: Named[] = [];
	const add = (
		kind: 'switch' | 'no-skill' | 'back',
		stop: StopPointName,
		from: HandoffCli,
		to: HandoffCli,
	) => {
		for (let repeat = 1; repeat <= REPEATS; repeat++) {
			const name = `${kind}-${stop}-${from}-${to}-${repeat}`;
			all.push({
				name,
				job: {
					...base(stop, from),
					kind,
					new: agent(to, from === to),
				},
			});
		}
	};

	const directions = CLIS.flatMap(from =>
		CLIS.filter(to => to !== from).map(to => [from, to] as const),
	);
	for (const stop of stops)
		for (const [from, to] of directions) add('switch', stop, from, to);
	if (flags.tier === 'full') return all;
	for (const cli of CLIS)
		for (const stop of ['editing', 'in-review'] as const)
			add('switch', stop, cli, cli);
	for (const [from, to] of [
		['codex', 'claude'],
		['claude', 'codex'],
		['claude', 'agy'],
	] as const)
		add('no-skill', 'in-review', from, to);
	for (const [from, to] of directions) add('back', 'editing', from, to);
	return all;
}

const logFile = (name: string) =>
	path.join(ROOT, 'logs', `${kindOf}-${name}.log`);

const readResult = (name: string): RunResult | null => {
	const file = path.join(results, `${name}.json`);
	return existsSync(file)
		? (JSON.parse(readFileSync(file, 'utf8')) as RunResult)
		: null;
};

const passed = (result: RunResult | null, {wrong, kind, stop}: JobSpec) => {
	if (result === null || result.error !== null) return false;
	if (wrong === null) return result.checks.every(({ok}) => ok);
	// Bad work passes when the check it is for fails.
	const {fails} = WRONG[kind === 'back' ? 'back' : stop][wrong]!;
	return result.checks.some(({what, ok}) => what === fails && !ok);
};

/** A run and its other repeats. */
const caseOf = (name: string) => name.replace(/-\d$/, '');

/**
 * The runs that are not done. One that failed takes its other repeats with it:
 * what was fixed for it may have changed them.
 */
function undone(all: Named[]): Named[] {
	if (verb === 'record')
		return all.filter(
			({name}) => !existsSync(path.join(recordings, `${name}.json`)),
		);
	const failed = new Set(
		all
			.filter(({name, job}) => {
				const result = readResult(name);
				return result !== null && !passed(result, job);
			})
			.map(({name}) => caseOf(name)),
	);
	return all.filter(
		({name}) => readResult(name) === null || failed.has(caseOf(name)),
	);
}

/** Every try of a run, a line each: its name and whether it passed. */
const attempts = path.join(ROOT, `attempts-${kindOf}.txt`);

function attemptsOf(name: string): number {
	if (!existsSync(attempts)) return 0;
	return readFileSync(attempts, 'utf8')
		.split('\n')
		.filter(line => line.endsWith(` ${name}`)).length;
}

/** What an agent wrote, without what a terminal would act on. */
const plain = (text: string) => text.replaceAll(/[^\u0020-\u007E]/g, '?');

async function runIn(slot: string, {name, job}: Named): Promise<void> {
	emptySlot(slot);
	const paths = inSlot(slot);
	const {recording} = job;
	const log = openSync(logFile(name), 'w', 0o600);
	const files = {log, readable: [`${recording}.tar`, `${recording}.json`]};
	if (job.kind !== 'record') {
		rmSync(path.join(results, `${name}.json`), {force: true});
		const unpacked = await runInBox(
			slot,
			['pack.ts', 'unpack', slot, recording],
			files,
		);
		assert.equal(unpacked, 0, logFile(name));
	}

	rmSync(paths.job, {recursive: true, force: true});
	writeFileSync(paths.job, JSON.stringify({...job, slot}), {flag: 'wx'});
	// The old agent is a recording, except where the space goes back to it.
	const real = [
		...(job.kind === 'record' || job.kind === 'back' ? [job.old] : []),
		...('new' in job ? [job.new] : []),
	].filter(({binary}) => binary !== null);
	const status = await runInBox(slot, ['run-one.ts', paths.job], {
		log,
		readable: [
			...(job.kind === 'record' ? [] : files.readable),
			...real.map(({binary}) => path.dirname(binary!)),
		],
		logins: [...new Set(real.map(({cli}) => cli))],
	});
	if (job.kind === 'record') {
		const recorded =
			status === 0 &&
			(await runInBox(slot, ['pack.ts', 'pack', slot], {log})) === 0 &&
			takeOut(paths.packed, `${recording}.tar`) &&
			takeOut(paths.recorded, `${recording}.json`);
		console.log(`${recorded ? 'RECORDED' : 'FAILED'} ${name}`);
		return;
	}

	takeOut(paths.transcript, path.join(results, `${name}.transcript.jsonl`));
	takeOut(paths.result, path.join(results, `${name}.json`));
	const result = readResult(name);
	const good = passed(result, job);
	appendFileSync(attempts, `${good ? 'PASS' : 'FAIL'} ${name}\n`);
	console.log(
		`${good ? 'PASS' : 'FAIL'} ${name} ${result ? `${result.seconds}s` : logFile(name)}, attempt ${attemptsOf(name)}`,
	);
	if (result?.error) console.log(`     ${plain(result.error).slice(0, 300)}`);
	for (const {what, ok} of result?.checks ?? [])
		if (!ok) console.log(`     not so: ${what}`);
}

/** The files beside each login. */
const besideLogins = () =>
	CLIS.flatMap(cli =>
		loginEntries(cli, homedir()).map(name =>
			path.join(loginDirectory(cli, homedir()), name),
		),
	);

/** Runs what is not done, a batch at a time, while the gates are open. */
async function runAll(): Promise<void> {
	const slots = Array.from({length: Number(flags.slots)}, (_, index) =>
		path.join(ROOT, `s${index + 1}`),
	);
	const left = undone(jobs()).filter(
		({name}) => wanted.length === 0 || wanted.some(part => name.includes(part)),
	);
	const used = flags.stub ? null : accountsUsed();
	console.log(`${left.length} to run`);
	while (left.length > 0) {
		if (used && !((await loginsLast()) && haveRoom(used))) {
			process.exitCode = 1;
			break;
		}

		const before = new Set(used ? besideLogins() : []);
		const batch = left.splice(0, slots.length);
		await Promise.all(
			batch.map(async (named, index) => runIn(slots[index]!, named)),
		);
		const made = used ? besideLogins().filter(file => !before.has(file)) : [];
		if (made.length > 0) {
			console.log(
				`STOP new beside a login, by this batch or by the user's own sessions: ${made.join(', ')}`,
			);
			process.exitCode = 1;
			break;
		}
	}

	for (const slot of slots) rmSync(slot, {recursive: true, force: true});
	const all = jobs();
	console.log(`${undone(all).length} of ${all.length} not done`);
	const again = all
		.map(({name}) => ({name, tries: attemptsOf(name)}))
		.filter(({tries}) => tries > 1);
	if (again.length > 0)
		console.log(
			`more than one attempt: ${again.map(({name, tries}) => `${name} ${tries}`).join(', ')}`,
		);
}

assert.equal(process.platform, 'linux', 'The box needs bubblewrap');
switch (verb ?? '') {
	case 'prove': {
		mkdirSync(ROOT, {recursive: true, mode: 0o700});
		for (const cli of CLIS)
			if (!(await prove(path.join(ROOT, 's0'), cli, binaryOf(cli))))
				process.exitCode = 1;
		break;
	}

	case 'record':
	case 'run': {
		assert.ok(
			Boolean(flags.stub) !== Boolean(flags.live),
			'Say --stub, or --live for real runs on your logins',
		);
		mkdirSync(ROOT, {recursive: true, mode: 0o700});
		for (const directory of [recordings, results, path.join(ROOT, 'logs')])
			mkdirSync(directory, {recursive: true});
		await runAll();
		break;
	}

	default: {
		throw new Error('Usage: agent-switch-eval.ts prove|record|run');
	}
}
