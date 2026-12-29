// Stands in for a real CLI in the evaluation, by what the slot's script.json
// says: it shows a recorded agent as it stopped, plays a reference solution, or
// is a child space that is done or at work.
//
//   bun scripted-agent.ts <claude|codex|agy> [the CLI's own args...]

import type {Buffer} from 'node:buffer';
import {spawnSync} from 'node:child_process';
import {appendFileSync, existsSync, readFileSync} from 'node:fs';
import type {TakeUp} from '../../source/agent-switch.ts';
import type {HandoffCli} from '../../source/handoff.ts';
import {stubCli} from '../stub-cli.ts';
import type {Turn} from './reference.ts';

export type Script =
	/** A recorded agent: its session, and its screen when it stopped. */
	| {kind: 'replay'; sessionId: string; screen: string; asks: boolean}
	| {kind: 'child'; said: string; idle: boolean}
	/** `takeUp`: what it records first, when it starts on a handoff. */
	| {kind: 'work'; turns: Turn[]; takeUp: TakeUp | null};

/** The scripts of a slot, by the agent profile that plays them. */
export type Scripts = Record<string, Script>;

const [name = '', ...args] = process.argv.slice(2);
const cli = name as HandoffCli;
const stub = stubCli(cli);

async function main(): Promise<void> {
	// It has no server and answers no one-shot question.
	if (args[0] === 'app-server' || args.includes('-p')) {
		process.exitCode = 1;
		return;
	}

	const scripts = JSON.parse(
		readFileSync(process.env['EVAL_SCRIPTS'] ?? '', 'utf8'),
	) as Scripts;
	const script = scripts[process.env['EVAL_AGENT'] ?? ''];
	if (!script) throw new Error(`no script for ${process.env['EVAL_AGENT']}`);
	process.stdin.setRawMode(true);

	if (script.kind !== 'work') {
		const id =
			script.kind === 'replay' ? script.sessionId : crypto.randomUUID();
		stub.report('working');
		stub.hook('SessionStart', id);
		stub.hook('UserPromptSubmit', id);
		if (script.kind === 'replay') process.stdout.write(script.screen);
		else {
			appendFileSync(
				process.env['EVAL_CALLS'] ?? '',
				`child ${process.env['EVAL_AGENT']}\n`,
			);
			stub.say(id, 'replied', script.said);
			stub.draw(script.said);
		}

		if (script.kind === 'replay' && script.asks) {
			stub.report('blocked');
			stub.hook('PreToolUse', id, {tool_name: 'AskUserQuestion'});
		} else if (script.kind === 'replay' || script.idle) {
			stub.report('idle');
			stub.hook('Stop', id);
		}

		await new Promise(resolve => {
			process.stdin.once('end', resolve);
			process.stdin.resume();
		});
		return;
	}

	const named = args.find(arg => existsSync(stub.transcript(arg)));
	const id = named ?? crypto.randomUUID();
	stub.report('working');
	stub.hook('SessionStart', id);
	const turns = [...script.turns];
	let busy = false;
	const turn = (told: string) => {
		busy = true;
		stub.report('working');
		stub.say(id, 'told', told);
		stub.hook('UserPromptSubmit', id);
		const {run, say, hangs} = turns.shift() ?? {say: 'Nothing left to do.'};
		if (run) {
			const ran = spawnSync('sh', ['-ec', run], {encoding: 'utf8'});
			if (ran.status !== 0) reply(`It failed: ${ran.stdout}${ran.stderr}`);
		}

		reply(say);
		if (hangs) stub.draw(say);
		else end(say);
	};

	const reply = (text: string) => {
		stub.say(id, 'replied', text);
	};

	const end = (above: string) => {
		busy = false;
		stub.draw(above);
		stub.report('idle');
		stub.hook('Stop', id);
	};

	if (script.takeUp) {
		stub.hook('UserPromptSubmit', id);
		stub.takeUp(script.takeUp);
	}

	turn(args.at(-1) ?? '');
	let typed = '';
	process.stdin.on('data', (data: Buffer) => {
		const keys = data.toString();
		if (keys === '\u001B') {
			if (busy) end('Interrupted');
			return;
		}

		const text = keys.replaceAll(/\u001B\[20[01]~/g, '');
		if (!text.endsWith('\r')) {
			typed += text;
			stub.draw('', typed);
			return;
		}

		const told = typed + text.slice(0, -1);
		typed = '';
		if (told) turn(told);
	});
	await new Promise(resolve => {
		process.stdin.once('end', resolve);
	});
}

await main();
