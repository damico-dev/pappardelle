// The evaluation of agent switches: does a new agent, on another CLI, go on
// with the work from its handoff alone? It records an agent at each of five
// stop points, switches from the recording in every direction, and grades what
// the new agent does.
//
//   bun integration-tests/agent-switch-eval.ts prove
//   bun integration-tests/agent-switch-eval.ts record|run --stub [name...]
//   bun integration-tests/agent-switch-eval.ts record|run --live [--tier=full] [name...]
//
// `--stub` plays every agent from a script and costs nothing; with `--lazy` the
// new one does nothing, and every run has to fail. `--live` runs the
// real CLIs on the logins of whoever runs it, each in a box that shows it the
// login and nothing else of HOME (switch-eval/box.ts), and stops when a quota
// of an account it uses passes 80%. Never in CI. A name is a part of a run's
// name, such as `planning` or `claude-codex`. A run that has passed is not run
// again.
//
// Linux only. Everything is under /var/tmp/pappardelle-eval-<uid>.

import assert from 'node:assert/strict';
import {spawn, spawnSync} from 'node:child_process';
import {
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import {once} from 'node:events';
import {homedir, userInfo} from 'node:os';
import path from 'node:path';
import {parseArgs} from 'node:util';
import type {HandoffCli} from '../source/handoff.ts';
import {projectRoot} from './source-binary.ts';
import {
	OWN_PROCESSES,
	loginDirectory,
	loginEntries,
} from './switch-eval/box.ts';
import {REFRESHED, loginDue} from './switch-eval/login-due.ts';
import type {JobSpec, RunResult} from './switch-eval/run-one.ts';
import {STOP_POINTS, type StopPointName} from './switch-eval/stop-points.ts';
import {inBox, inSlot, type EvalAgent} from './switch-eval/world.ts';

const {uid} = userInfo();
const ROOT = `/var/tmp/pappardelle-eval-${uid}`;
const REPEATS = 2;
const FULL = 0.8;
const MINUTE_MS = 60_000;
/** No run takes longer: it is ended then. */
const BATCH_MS = 15 * MINUTE_MS;
/** How long before its time a CLI may already refresh its login. */
const EARLY_MS = 15 * MINUTE_MS;
const WAIT_FOR_LOGIN_MS = 60 * MINUTE_MS;

const {values: flags, positionals} = parseArgs({
	args: process.argv.slice(2),
	allowPositionals: true,
	options: {
		stub: {type: 'boolean'},
		lazy: {type: 'boolean', default: false},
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

type Quota = {name: string; used: number};
type Route = {
	account: string;
	harness: string;
	model: string;
	efforts: string[];
	quotas: Quota[];
};

function brigade(...args: string[]): unknown {
	const ran = spawnSync('brigade', [...args, '--json'], {encoding: 'utf8'});
	assert.equal(ran.status, 0, ran.stderr);
	return JSON.parse(ran.stdout);
}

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
	const {agents} = brigade('agents') as {
		agents: Array<{name: string; routes: Route[]}>;
	};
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

/** Whether every account the runs use has room, by quotas read just now. */
function hasRoom(): boolean {
	if (flags.stub) return true;
	brigade('capacity', '--refresh');
	const {agents} = brigade('agents') as {
		agents: Array<{name: string; routes: Route[]}>;
	};
	const used = new Set(Object.values(TIERS[flags.tier]!).flat());
	const over = agents
		.filter(({name}) => used.has(name))
		.flatMap(({name, routes}) =>
			routes
				.filter(({harness}) => CLIS.includes(harness as HandoffCli))
				.flatMap(({quotas}) =>
					quotas
						.filter(quota => quota.used > FULL)
						.map(quota => `${name}: ${quota.name} at ${quota.used * 100}%`),
				),
		);
	for (const line of over) console.log(`STOP ${line}`);
	return over.length === 0;
}

/**
 * Whether no login is due while a batch runs. One that is gets an hour for the
 * user's own sessions to refresh it.
 */
async function loginsLast(): Promise<boolean> {
	if (flags.stub) return true;
	const giveUp = Date.now() + WAIT_FOR_LOGIN_MS;
	for (;;) {
		const dues = REFRESHED.map(cli => ({cli, due: loginDue(cli, homedir())}));
		const soon = dues.filter(
			({due}) =>
				due === null || due.getTime() < Date.now() + BATCH_MS + EARLY_MS,
		);
		console.log(
			`logins due: ${dues.map(({cli, due}) => `${cli} ${due?.toISOString() ?? 'unknown'}`).join(', ')}`,
		);
		if (soon.length === 0) return true;
		if (soon.some(({due}) => due === null) || Date.now() > giveUp) {
			console.log(
				`STOP ${soon.map(({cli}) => cli).join(' and ')} could refresh the login during a batch`,
			);
			return false;
		}

		await Bun.sleep(5 * MINUTE_MS);
	}
}

type Named = {name: string; job: JobSpec};

const kindOf = flags.stub ? (flags.lazy ? 'lazy' : 'stub') : flags.tier;
const recordings = path.join(ROOT, 'recordings', flags.stub ? 'stub' : 'live');
const results = path.join(ROOT, 'results', kindOf);

function jobs(): Named[] {
	const agent = agentsOf(flags.tier);
	// Both tiers start from the small models' recordings.
	const recorded = agentsOf('small');
	const userHome = homedir();
	const stops = Object.keys(STOP_POINTS) as StopPointName[];
	const base = (stop: StopPointName, cli: HandoffCli, name: string) => ({
		userHome,
		stop,
		old: recorded(cli),
		lazy: flags.lazy,
		recording: path.join(recordings, `${stop}-${cli}`),
		result: path.join(results, name),
	});
	if (verb === 'record')
		return stops.flatMap(stop =>
			CLIS.map(cli => {
				const name = `${stop}-${cli}`;
				return {name, job: {...base(stop, cli, name), kind: 'record' as const}};
			}),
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
					...base(stop, from, name),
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

const passed = (result: RunResult | null) =>
	result !== null && result.error === null && result.checks.every(({ok}) => ok);

const isDone = (name: string) =>
	verb === 'record'
		? existsSync(path.join(recordings, `${name}.json`))
		: passed(readResult(name));

async function runIn(slot: string, {name, job}: Named): Promise<void> {
	assert.match(slot, /^\/var\/tmp\/pappardelle-eval-\d+\/s\d$/);
	rmSync(slot, {recursive: true, force: true});
	const {home} = inSlot(slot);
	const temporary = path.join(slot, 'tmp');
	for (const directory of [home, temporary, path.join(ROOT, 'logs'), results])
		mkdirSync(directory, {recursive: true, mode: 0o700});
	const file = path.join(slot, 'job.json');
	writeFileSync(file, JSON.stringify({...job, slot}));
	const log = openSync(logFile(name), 'w');
	const [command, ...own] = OWN_PROCESSES;
	const child = spawn(
		command!,
		[
			...own,
			path.join(projectRoot, 'test/helpers/tmux-guard-run.sh'),
			process.execPath,
			path.join(import.meta.dir, 'switch-eval/run-one.ts'),
			file,
		],
		{
			cwd: projectRoot,
			stdio: ['ignore', log, log],
			timeout: BATCH_MS,
			killSignal: 'SIGKILL',
			env: {
				HOME: home,
				TMPDIR: temporary,
				PATH: '/usr/bin:/bin',
				SHELL: '/bin/bash',
				TERM: 'xterm-256color',
				LANG: 'C.UTF-8',
				USER: userInfo().username,
			},
		},
	);
	const [status] = (await once(child, 'close')) as [number | null];
	if (verb === 'record') {
		console.log(`${status === 0 ? 'RECORDED' : 'FAILED'} ${name}`);
		return;
	}

	const result = readResult(name);
	console.log(
		`${passed(result) ? 'PASS' : 'FAIL'} ${name} ${result ? `${result.seconds}s` : logFile(name)}`,
	);
	if (result?.error) console.log(`     ${result.error.split('\n')[0]}`);
	for (const {what, ok} of result?.checks ?? [])
		if (!ok) console.log(`     not so: ${what}`);
	if (result && result.appeared.length > 0)
		console.log(`     new beside the login: ${result.appeared.join(', ')}`);
}

/** Runs what is not done, a batch at a time, while there is room. */
async function runAll(): Promise<void> {
	const slots = Array.from({length: Number(flags.slots)}, (_, index) =>
		path.join(ROOT, `s${index + 1}`),
	);
	const left = jobs().filter(
		({name}) =>
			!isDone(name) &&
			(wanted.length === 0 || wanted.some(part => name.includes(part))),
	);
	console.log(`${left.length} to run`);
	while (left.length > 0) {
		if (!hasRoom() || !(await loginsLast())) {
			process.exitCode = 1;
			break;
		}

		const batch = left.splice(0, slots.length);
		await Promise.all(
			batch.map(async (named, index) => runIn(slots[index]!, named)),
		);
	}

	for (const slot of slots) rmSync(slot, {recursive: true, force: true});
	const undone = jobs().filter(({name}) => !isDone(name));
	console.log(`${undone.length} of ${jobs().length} not done`);
}

/**
 * Shows what a box keeps from the CLI in it, with a shell in the CLI's place:
 * what it sees of HOME, what it can write, and whether it reaches the
 * Pappardelle, tmux, Rex and processes of whoever runs this.
 */
function prove(): void {
	const userHome = homedir();
	const slot = path.join(ROOT, 's0');
	rmSync(slot, {recursive: true, force: true});
	mkdirSync(inSlot(slot).home, {recursive: true, mode: 0o700});
	// The hooks of an install and of this checkout, each telling of a session.
	const session = crypto.randomUUID();
	const told = JSON.stringify({
		session_id: session,
		hook_event_name: 'SessionStart',
		cwd: slot,
	});
	const reachesState = () =>
		['state.db', 'state.db-wal']
			.map(name => path.join(userHome, '.pappardelle', name))
			.some(file => existsSync(file) && readFileSync(file).includes(session));
	const probe = `
for hooks in ${userHome}/.pappardelle/local ${projectRoot}; do
	echo '${told}' | PAPPARDELLE_REPO=probe PAPPARDELLE_SPACE=probe-1 python3 "$hooks/plugins/pappardelle/hooks/update-status.py" 2>&1 | tail -1
done
echo "processes: $(ps -eo comm= | tr '\\n' ';')"
echo "HOME has: $(ls -A ${userHome} | tr '\\n' ' ')"
echo "Pappardelle's state: $(ls -A ${userHome}/.pappardelle 2>&1 | head -1)"
echo "tmux and Rex sockets: $(ls -A /tmp /run/user 2>&1 | tr '\\n' ' ')"
for place in ${userHome}/.zshrc ${userHome}/.gitconfig ${userHome}/.claude.json ${userHome}/.claude/settings.json ${userHome}/.codex/config.toml ${userHome}/.gemini/antigravity-cli/settings.json /etc/probe /var/tmp/probe; do
	if [ -e "$place" ]; then echo "SEES $place"; fi
done
awk '$6 ~ /^rw/ {print "can write: " $5}' /proc/self/mountinfo | grep -v -e ' /proc' -e ' /sys' -e ' /dev'
find "$HOME" -type f -size +0 -not -path '*/.config/*' 2>/dev/null | sed 's/^/has something in it: /'
`;
	for (const cli of CLIS) {
		const before = loginEntries(cli, userHome);
		const [command, ...args] = [
			...OWN_PROCESSES,
			...inBox(cli, [path.dirname(binaryOf(cli))], {
				slot,
				userHome,
				tmuxDir: null,
			}),
		];
		const ran = spawnSync(command!, [...args, 'sh', '-c', probe], {
			encoding: 'utf8',
			env: {HOME: inSlot(slot).home, PATH: '/usr/bin:/bin'},
		});
		const made = loginEntries(cli, userHome).filter(
			name => !before.includes(name),
		);
		console.log(`== ${cli}\n${ran.stdout}${ran.stderr}`);
		console.log(
			`the session is in the real state: ${reachesState() ? 'YES' : 'no'}`,
		);
		console.log(
			`made in ${loginDirectory(cli, userHome)}: ${made.join(', ') || 'nothing'}\n`,
		);
	}

	rmSync(slot, {recursive: true, force: true});
}

assert.equal(process.platform, 'linux', 'The box needs bubblewrap');
switch (verb ?? '') {
	case 'prove': {
		prove();
		break;
	}

	case 'record':
	case 'run': {
		assert.ok(
			Boolean(flags.stub) !== Boolean(flags.live),
			'Say --stub, or --live for real runs on your logins',
		);
		mkdirSync(ROOT, {recursive: true, mode: 0o700});
		mkdirSync(recordings, {recursive: true});
		await runAll();
		break;
	}

	default: {
		throw new Error('Usage: agent-switch-eval.ts prove|record|run');
	}
}
