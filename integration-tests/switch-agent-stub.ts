// Stands in for claude, codex and agy in the agent-switch checks, and does with
// a handoff what the check's plan file says.
//
//   bun switch-agent-stub.ts <claude|codex|agy> [the CLI's own args...]

import type {Buffer} from 'node:buffer';
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import {once} from 'node:events';
import path from 'node:path';
import {createInterface} from 'node:readline';
import {buildResumeReport} from '../source/program-resume.ts';
import type {HandoffCli} from '../source/handoff.ts';
import {CLEAR, RULE, stubCli} from './stub-cli.ts';

export type StubPlan = Record<
	string,
	/**
	 * `works`: it changes a file and never confirms. `ask`: it waits at a
	 * permission prompt, then takes the handoff up. `compose`: it draws an empty
	 * input box and keeps what is typed into it. `limit`: its account is at its
	 * usage limit, so its first turn ends there.
	 */
	'take-up' | 'ignore' | 'fail' | 'works' | 'ask' | 'compose' | 'limit'
>;
export type StubRun = {
	profile: string;
	args: string[];
	pid: number;
	sessionId: string;
	handoff?: string;
	accepted?: boolean;
	/** The key its permission prompt got. */
	answered?: string;
	/** brigade's account, for one the fake brigade started. */
	account?: string;
	/** Whether its terminal takes a resume record from it. */
	hasResumeToken: boolean;
};

/** The command an `ask` agent waits to run. */
export const ASKED = 'touch asked.txt';

const [cli = '', ...args] = process.argv.slice(2);
const profile = process.env['STUB_PROFILE'] ?? '';
const root = process.env['STUB_ROOT'] ?? '';
const {draw, transcript, say, hook, report, pappardelle, takeUp} = stubCli(
	cli as HandoffCli,
);

function record(run: StubRun): void {
	appendFileSync(path.join(root, 'runs.jsonl'), `${JSON.stringify(run)}\n`);
}

/** Claude's prompt for a Bash call, until a key answers it. */
async function askPermission(): Promise<string> {
	report('blocked');
	process.stdout.write(
		[
			CLEAR + RULE,
			' Bash command',
			' Mark the shed',
			'╌'.repeat(40),
			` ${ASKED}`,
			'╌'.repeat(40),
			' Do you want to proceed?',
			' ❯ 1. Yes',
			'   2. No',
			' Esc to cancel',
			'',
		].join('\n'),
	);
	process.stdin.setRawMode(true);
	const [key] = (await once(process.stdin, 'data')) as [Buffer];
	process.stdin.setRawMode(false);
	process.stdin.pause();
	process.stdout.write(CLEAR);
	report('working');
	return key.toString();
}

/** Claude's input box, with the cursor in it. */
const drawComposer = () =>
	process.stdout.write(
		`${CLEAR}${RULE}\n❯ ${'\n'.repeat(8)}${RULE}\u001B[2;3H`,
	);

/**
 * The turn ends at the usage limit of the CLI's account, as each CLI shows and
 * reports it. The limit resets at the time in the check's `resets` file.
 */
function stopAtLimit(id: string): void {
	const resets = new Date(readFileSync(path.join(root, 'resets'), 'utf8'));
	draw(
		{
			claude: "  ⎿  You've hit your session limit",
			codex: `■ You've hit your usage limit. Upgrade your plan or try again at ${resets
				.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'})
				.replace('\u202F', ' ')}.`,
			agy: '✕ Quota exhausted for Gemini Models',
		}[cli as HandoffCli],
		`half a thought for ${profile}`,
	);
	report('idle');
	if (cli === 'claude')
		hook('StopFailure', id, {
			error: 'rate_limit',
			last_assistant_message: "You've hit your session limit",
		});
}

async function main(): Promise<void> {
	if (args.includes('/quota')) {
		const resets = readFileSync(path.join(root, 'resets'), 'utf8');
		console.log(`Gemini Models\t5h\t0%\t${resets}`);
		return;
	}

	// The approval check asks claude about each command.
	if (args.includes('-p')) {
		console.log('{"structured_output":{"approve":true,"reason":"a stub"}}');
		return;
	}

	const plan = JSON.parse(
		readFileSync(path.join(root, 'plan.json'), 'utf8'),
	) as StubPlan;
	if (args[0] === 'app-server' || plan[profile] === 'fail') {
		console.error('stub: cannot start');
		process.exitCode = 1;
		return;
	}

	const named = args.find(arg => existsSync(transcript(arg)));
	const forks = args.includes('--fork-session') || args.includes('fork');
	const sessionId = named !== undefined && !forks ? named : crypto.randomUUID();
	const file = transcript(sessionId);
	mkdirSync(path.dirname(file), {recursive: true});
	if (named !== undefined && forks) copyFileSync(transcript(named), file);

	const last = args.at(-1) ?? '';
	const prompt = last.includes(' ') && !last.includes('=') ? last : '';
	const token = process.env['OSC7577_TOKEN'];
	const run: StubRun = {
		profile,
		args,
		pid: process.pid,
		sessionId,
		account: process.env['FAKE_BRIGADE_ACCOUNT'],
		hasResumeToken: Boolean(token),
	};
	if (token)
		process.stdout.write(
			buildResumeReport(
				{
					pid: process.pid,
					time: Math.floor(Date.now() / 1000),
					argv: [
						process.execPath,
						import.meta.path,
						cli,
						'--from-record',
						'--resume',
						sessionId,
					],
					cwd: process.cwd(),
				},
				token,
			),
		);
	report('working');
	hook('SessionStart', sessionId);
	if (prompt) {
		say(sessionId, 'told', prompt);
		hook('UserPromptSubmit', sessionId);
	}

	if (prompt.includes('space_handoff_read')) {
		if (plan[profile] === 'ask') run.answered = await askPermission();
		if (plan[profile] === 'take-up' || plan[profile] === 'ask') {
			Object.assign(run, takeUp());
			say(sessionId, 'replied', `${profile} went on with the work`);
		} else if (plan[profile] === 'works') {
			writeFileSync(path.join(process.cwd(), `by-${profile}.txt`), 'work\n');
		}
	} else if (prompt) {
		say(sessionId, 'replied', `${profile} did the first step`);
	}

	record(run);
	process.on('SIGUSR1', () => {
		stopAtLimit(sessionId);
	});
	process.on('SIGUSR2', () => {
		report('working');
		hook('UserPromptSubmit', sessionId);
		say(sessionId, 'told', 'Switch yourself to sol');
		const asked = pappardelle(
			'switch-agent',
			process.env['PAPPARDELLE_SPACE'] ?? '',
			'--agent-profile=sol',
			'--no-wait',
		);
		// The turn it asked in goes on for a while.
		setTimeout(() => {
			say(
				sessionId,
				'replied',
				asked.ok ? 'The turn ends after the ask' : asked.text,
			);
			report('idle');
			hook('Stop', sessionId);
		}, 3000);
	});
	const limited = plan[profile] === 'limit' && prompt !== '';
	if (limited) stopAtLimit(sessionId);
	else {
		report('idle');
		hook('Stop', sessionId);
	}

	const composes = plan[profile] === 'compose';
	if (composes) drawComposer();
	else if (!limited) console.log(`${profile} is idle`);
	for await (const line of createInterface({input: process.stdin})) {
		say(sessionId, 'told', line);
		if (composes) drawComposer();
		report('idle');
	}
}

await main();
