// What the stand-ins for claude, codex and agy have in common: each keeps its
// conversation where that CLI does and in its format, and reports through
// Pappardelle's own hooks and OSC 7501.

import {spawnSync} from 'node:child_process';
import {appendFileSync, mkdirSync} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import type {TakeUp} from '../source/agent-switch.ts';
import type {HandoffCli} from '../source/handoff.ts';

const repoRoot = path.join(import.meta.dir, '..');

export const CLEAR = '\u001B[H\u001B[2J\u001B[3J';
export const RULE = '─'.repeat(40);

export function stubCli(cli: HandoffCli) {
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

			case 'agy': {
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

			case 'agy': {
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

	function accept(
		task = 'the stub task',
		nextStep = 'the next step',
		decisions: string[] = [],
	) {
		return pappardelle(
			'handoff',
			'accept',
			'--task',
			task,
			'--next-step',
			nextStep,
			...decisions.flatMap(decision => ['--decision', decision]),
		);
	}

	/** Reads every page of the handoff, and takes it up only then. */
	function takeUp(said?: TakeUp): {handoff: string; accepted: boolean} {
		let handoff = '';
		for (let page = 1; ; page++) {
			if (page === 1 && accept().ok)
				throw new Error('accepted before it was read');
			const read = pappardelle('handoff', 'read', '--page', String(page));
			if (!read.ok) throw new Error(read.text);
			handoff += read.text;
			if (!read.text.includes(`Read page ${page + 1} next`)) break;
		}

		const {ok} = accept(said?.task, said?.nextStep, said?.decisions);
		return {handoff, accepted: ok};
	}

	/** Adds a message to the conversation `id`. */
	function say(id: string, kind: 'told' | 'replied', text: string): void {
		const file = transcript(id);
		mkdirSync(path.dirname(file), {recursive: true});
		appendFileSync(file, `${JSON.stringify(lines(kind, text))}\n`);
	}

	/** The CLI's screen with `above` on it and `text` in its input box. */
	function draw(above: string, text = ''): void {
		const box = {
			claude: [RULE, `❯ ${text}`, RULE],
			codex: ['', `› ${text}`, '', '  GPT-6.2-Sol default · /tmp/repo'],
			agy: [
				RULE,
				`\u001B[94m>\u001B[39m ${text}`,
				RULE,
				'auto · Gemini 4 Neon · medium',
			],
		}[cli];
		process.stdout.write(`${CLEAR}${[above, ...box].join('\n')}\n`);
	}

	return {draw, transcript, say, hook, report, pappardelle, accept, takeUp};
}
