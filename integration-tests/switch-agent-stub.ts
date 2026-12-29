// Stands in for claude, codex and agy in agent-switch-check.ts. It keeps its
// conversation where that CLI does, reports through Pappardelle's own hooks and
// OSC 7501, and does with a handoff what the check's plan file says.
//
//   bun switch-agent-stub.ts <claude|codex|agy> [the CLI's own args...]

import type {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {
	appendFileSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import {once} from 'node:events';
import {homedir} from 'node:os';
import path from 'node:path';
import {createInterface} from 'node:readline';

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
};

/** The command an `ask` agent waits to run. */
export const ASKED = 'touch asked.txt';

const [cli = '', ...args] = process.argv.slice(2);
const profile = process.env['STUB_PROFILE'] ?? '';
const root = process.env['STUB_ROOT'] ?? '';
const repoRoot = path.join(import.meta.dir, '..');

function transcript(id: string): string {
	switch (cli) {
		case 'claude': {
			return path.join(homedir(), '.claude/projects/stub', `${id}.jsonl`);
		}

		case 'codex': {
			return path.join(
				homedir(),
				'.codex/sessions/2026/01/01',
				`rollout-2026-01-01T00-00-00-${id}.jsonl`,
			);
		}

		default: {
			return path.join(
				homedir(),
				'.gemini/antigravity-cli/brain',
				id,
				'.system_generated/logs/transcript_full.jsonl',
			);
		}
	}
}

function lines(kind: 'told' | 'replied', text: string): unknown {
	const at = new Date().toISOString();
	switch (cli) {
		case 'claude': {
			return kind === 'told'
				? {
						type: 'user',
						timestamp: at,
						origin: {kind: 'human'},
						message: {role: 'user', content: text},
					}
				: {
						type: 'assistant',
						timestamp: at,
						message: {content: [{type: 'text', text}]},
					};
		}

		case 'codex': {
			return {
				type: 'event_msg',
				timestamp: at,
				payload: {
					type: 'item_completed',
					item: {
						type: kind === 'told' ? 'UserMessage' : 'AgentMessage',
						content: [{type: kind === 'told' ? 'text' : 'Text', text}],
					},
				},
			};
		}

		default: {
			return kind === 'told'
				? {
						type: 'USER_INPUT',
						created_at: at,
						content: `<USER_REQUEST>\n${text}\n</USER_REQUEST>`,
					}
				: {
						type: 'PLANNER_RESPONSE',
						created_at: at,
						status: 'DONE',
						content: text,
					};
		}
	}
}

function hook(
	event: string,
	id: string,
	more: Record<string, string> = {},
): void {
	const script =
		cli === 'claude' ? 'update-status.py' : 'record-agent-session.py';
	spawnSync(
		'python3',
		[path.join(repoRoot, 'plugins/pappardelle/hooks', script)],
		{
			input: JSON.stringify(
				cli === 'agy'
					? {conversationId: id, workspacePaths: [process.cwd()]}
					: {
							session_id: id,
							hook_event_name: event,
							cwd: process.cwd(),
							...more,
						},
			),
		},
	);
}

const app = {claude: 'claude-code', codex: 'codex', agy: 'antigravity'}[cli];

const report = (state: 'idle' | 'working' | 'blocked') =>
	process.stdout.write(`\u001B]7501;state=${state}:app=${app}\u0007`);

function pappardelle(...words: string[]): {ok: boolean; text: string} {
	const ran = spawnSync(
		process.execPath,
		[path.join(repoRoot, 'source/cli.tsx'), ...words],
		{
			encoding: 'utf8',
			env:
				cli === 'codex'
					? // Codex runs commands in its daemon, with the environment of
						// whichever agent started that: main's here.
						{...process.env, PAPPARDELLE_SPACE: undefined}
					: process.env,
		},
	);
	return {ok: ran.status === 0, text: ran.stdout + ran.stderr};
}

function record(run: StubRun): void {
	appendFileSync(path.join(root, 'runs.jsonl'), `${JSON.stringify(run)}\n`);
}

function accept() {
	return pappardelle(
		'handoff',
		'accept',
		'--task',
		'the stub task',
		'--next-step',
		'the next step',
	);
}

const CLEAR = '\u001B[H\u001B[2J\u001B[3J';
const RULE = '─'.repeat(40);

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
	const unsent = `half a thought for ${profile}`;
	const screen = {
		claude: [
			"  ⎿  You've hit your session limit",
			'',
			RULE,
			`❯ ${unsent}`,
			RULE,
		],
		codex: [
			`■ You've hit your usage limit. Upgrade your plan or try again at ${resets
				.toLocaleTimeString('en-US', {hour: 'numeric', minute: '2-digit'})
				.replace('\u202F', ' ')}.`,
			'',
			`› ${unsent}`,
			'',
			'  GPT-6.2-Sol default · /tmp/repo',
		],
		agy: [
			'✕ Quota exhausted for Gemini Models',
			RULE,
			`\u001B[94m>\u001B[39m ${unsent}`,
			RULE,
			'auto · Gemini 4 Neon · medium',
		],
	}[cli]!;
	process.stdout.write(CLEAR + screen.join('\n') + '\n');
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
	const say = (kind: 'told' | 'replied', text: string) => {
		appendFileSync(file, `${JSON.stringify(lines(kind, text))}\n`);
	};

	const last = args.at(-1) ?? '';
	const prompt = last.includes(' ') && !last.includes('=') ? last : '';
	const run: StubRun = {profile, args, pid: process.pid, sessionId};
	report('working');
	hook('SessionStart', sessionId);
	if (prompt) {
		say('told', prompt);
		hook('UserPromptSubmit', sessionId);
	}

	if (prompt.includes('space_handoff_read')) {
		if (plan[profile] === 'ask') run.answered = await askPermission();
		if (plan[profile] === 'take-up' || plan[profile] === 'ask') {
			run.handoff = '';
			for (let page = 1; ; page++) {
				const early = page === 1 ? accept() : null;
				if (early?.ok) throw new Error('accepted before it was read');
				const read = pappardelle('handoff', 'read', '--page', String(page));
				if (!read.ok) throw new Error(read.text);
				run.handoff += read.text;
				if (!read.text.includes(`Read page ${page + 1} next`)) break;
			}

			run.accepted = accept().ok;
			say('replied', `${profile} went on with the work`);
		} else if (plan[profile] === 'works') {
			writeFileSync(path.join(process.cwd(), `by-${profile}.txt`), 'work\n');
		}
	} else if (prompt) {
		say('replied', `${profile} did the first step`);
	}

	record(run);
	process.on('SIGUSR1', () => {
		stopAtLimit(sessionId);
	});
	process.on('SIGUSR2', () => {
		report('working');
		hook('UserPromptSubmit', sessionId);
		say('told', 'Switch yourself to sol');
		const asked = pappardelle(
			'switch-agent',
			process.env['PAPPARDELLE_SPACE'] ?? '',
			'--agent-profile=sol',
			'--no-wait',
		);
		// The turn it asked in goes on for a while.
		setTimeout(() => {
			say('replied', asked.ok ? 'The turn ends after the ask' : asked.text);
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
		say('told', line);
		if (composes) drawComposer();
		report('idle');
	}
}

await main();
