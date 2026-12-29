// Claude Code's transcript, ~/.claude/projects/<cwd>/<session>.jsonl.

import path from 'node:path';
import {
	EventLog,
	progressStatus,
	records,
	text,
	type AskedQuestion,
	type Conversation,
	type ConversationEvent,
	type TranscriptReader,
} from './conversation.ts';
import {isRecord} from './is-record.ts';

type Ran = Extract<ConversationEvent, {kind: 'ran'}>;
type PendingCall = {
	name: string;
	input: Record<string, unknown>;
	event?: ConversationEvent;
};

const COMMAND_NAME = /<command-name>\/?([^<]+)<\/command-name>/;
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/;
const SKILL_BASE = /^Base directory for this skill: (.+)$/m;
const EXIT_CODE = /^Exit code (\d+)\n?/;
const PEER_MESSAGE =
	/<cross-session-message\b([^>]*)>([\s\S]*?)<\/cross-session-message>/;
// What Claude Code writes to the agent itself: a task's notification, a
// script's result, a teammate it started.
const OWN_TEXT =
	/^(?:<(?!pasted_content)|Another Claude session sent a message:)/;
const INTERRUPTED = '[Request interrupted by user';
// Code Mode's scripts end after their call returned; their output comes in a
// later result, as an event that names the script.
const SCRIPT_RESULT =
	/<event\b[^>]*\bkind="repl-eval"[^>]*\beval="(\d+)"[^>]*>([\s\S]*?)<\/event>/g;

function peerMessage(said: string): {from: string; text: string} | null {
	const message = PEER_MESSAGE.exec(said);
	if (!message) return null;
	const name = /\bfrom-name="([^"]*)"/.exec(message[1]!)?.[1];
	return {from: name || 'an agent', text: message[2]!.trim()};
}

function contentText(content: unknown): string {
	if (typeof content === 'string') return content;
	return records(content)
		.filter(part => part['type'] === 'text')
		.map(part => text(part['text']))
		.join('\n');
}

function askedQuestions(input: Record<string, unknown>): AskedQuestion[] {
	return records(input['questions']).map(question => ({
		question: text(question['question']),
		options: records(question['options']).map(option => text(option['label'])),
		answer: null,
	}));
}

export class ClaudeTranscriptReader implements TranscriptReader {
	private readonly log = new EventLog();
	private readonly calls = new Map<string, PendingCall>();
	private readonly scripts = new Map<string, Ran>();
	private readonly tasks = new Map<
		string,
		{title: string; status: ReturnType<typeof progressStatus>}
	>();

	private queued: string[] = [];

	entry(entry: Record<string, unknown>): void {
		if (entry['isSidechain'] === true) return;
		const at = text(entry['timestamp']) || null;
		switch (entry['type']) {
			case 'user': {
				this.user(entry, at);
				break;
			}

			case 'assistant': {
				this.assistant(entry, at);
				break;
			}

			case 'queue-operation': {
				this.queue(entry);
				break;
			}

			case 'pr-link': {
				const url = text(entry['prUrl']);
				if (url) this.log.add({kind: 'linked-pr', url}, at);
				break;
			}

			case 'attachment': {
				const {attachment} = entry;
				if (!isRecord(attachment)) break;
				if (attachment['type'] === 'session_cron_carry')
					for (const timer of records(attachment['tasks'])) this.timer(timer);
				// A message that reached the agent in the middle of its turn.
				if (attachment['type'] === 'queued_command')
					this.message(
						typeof attachment['prompt'] === 'string'
							? attachment['prompt']
							: contentText(attachment['prompt']),
						at,
					);
				break;
			}

			default: {
				break;
			}
		}
	}

	finish(): Conversation {
		return this.log.conversation(
			this.queued.flatMap(queued => {
				const peer = peerMessage(queued);
				if (peer) return [`[from @${peer.from}] ${peer.text}`];
				return queued.trim() === '' || OWN_TEXT.test(queued) ? [] : [queued];
			}),
		);
	}

	private message(said: string, at: string | null): void {
		const peer = peerMessage(said);
		if (peer) this.log.add({kind: 'told', ...peer}, at);
		else if (!OWN_TEXT.test(said)) this.log.told(said, at);
	}

	private user(entry: Record<string, unknown>, at: string | null): void {
		const message = isRecord(entry['message']) ? entry['message'] : {};
		for (const part of records(message['content']))
			if (part['type'] === 'tool_result') this.result(part, entry, at);
		const said = contentText(message['content']).trim();
		if (said === '') return;
		if (entry['isCompactSummary'] === true) {
			this.log.add({kind: 'summary', text: said}, at);
			return;
		}

		if (said.startsWith(INTERRUPTED)) {
			this.log.add({kind: 'interrupted'}, at);
			return;
		}

		const origin = isRecord(entry['origin']) ? entry['origin'] : {};
		if (origin['kind'] === 'peer') {
			this.log.add(
				{
					kind: 'told',
					from: text(origin['name']) || text(origin['from']) || 'an agent',
					text: text(origin['body']) || said,
				},
				at,
			);
			return;
		}

		const base = SKILL_BASE.exec(said);
		if (entry['isMeta'] === true) {
			if (base) {
				const dir = base[1]!.trim();
				this.log.skillLoaded(
					path.basename(dir),
					path.join(dir, 'SKILL.md'),
					at,
				);
			}

			return;
		}

		const command = COMMAND_NAME.exec(said);
		if (command) {
			const args = COMMAND_ARGS.exec(said)?.[1]?.trim() ?? '';
			this.log.told(`/${command[1]!.trim()}${args && ` ${args}`}`, at);
			return;
		}

		if (origin['kind'] === 'human') this.log.told(said, at);
		else if (origin['kind'] === undefined) this.message(said, at);
	}

	private assistant(entry: Record<string, unknown>, at: string | null): void {
		const message = isRecord(entry['message']) ? entry['message'] : {};
		const said = contentText(message['content']).trim();
		if (said !== '') this.log.add({kind: 'replied', text: said}, at);
		for (const part of records(message['content'])) {
			if (part['type'] !== 'tool_use') continue;
			const input = isRecord(part['input']) ? part['input'] : {};
			const call: PendingCall = {name: text(part['name']), input};
			this.calls.set(text(part['id']), call);
			switch (call.name) {
				case 'Bash':
				case 'REPL': {
					call.event = this.log.add(
						{
							kind: 'ran',
							command: text(input[call.name === 'Bash' ? 'command' : 'code']),
							outcome: 'unfinished',
							exitCode: null,
							output: '',
						},
						at,
					);
					break;
				}

				case 'AskUserQuestion': {
					call.event = this.log.add(
						{kind: 'asked', questions: askedQuestions(input)},
						at,
					);
					break;
				}

				case 'Skill': {
					this.log.add(
						{
							kind: 'skill',
							name: text(input['skill']),
							args: text(input['args']),
							file: null,
						},
						at,
					);
					break;
				}

				default: {
					break;
				}
			}
		}
	}

	private result(
		part: Record<string, unknown>,
		entry: Record<string, unknown>,
		at: string | null,
	): void {
		const output = contentText(part['content']);
		for (const [, script, result] of output.matchAll(SCRIPT_RESULT)) {
			const ran = this.scripts.get(script!);
			if (!ran) continue;
			ran.output = result!.trim();
			ran.outcome = ran.output.includes('<error>') ? 'failed' : 'ok';
		}

		const id = text(part['tool_use_id']);
		const call = this.calls.get(id);
		if (!call) return;
		this.calls.delete(id);
		const failed = part['is_error'] === true;
		const detail = isRecord(entry['toolUseResult'])
			? entry['toolUseResult']
			: {};
		const {event, input} = call;
		if (event?.kind === 'ran') {
			if (detail['asyncDispatched'] === true) {
				this.scripts.set(String(detail['evalId']), event);
				return;
			}

			const exit = EXIT_CODE.exec(output);
			event.output = (
				[detail['stdout'], detail['stderr']]
					.map(stream => text(stream))
					.filter(Boolean)
					.join('\n') || output.replace(EXIT_CODE, '')
			).trim();
			event.outcome = failed
				? 'failed'
				: detail['backgroundTaskId']
					? 'background'
					: 'ok';
			event.exitCode = exit
				? Number(exit[1])
				: event.outcome === 'ok' && call.name === 'Bash'
					? 0
					: null;
			return;
		}

		if (event?.kind === 'asked') {
			const answers = isRecord(detail['answers']) ? detail['answers'] : {};
			for (const question of event.questions)
				question.answer = text(answers[question.question]) || null;
			return;
		}

		if (failed) return;
		switch (call.name) {
			case 'Write':
			case 'Edit': {
				this.log.add({kind: 'wrote', path: text(input['file_path'])}, at);
				break;
			}

			case 'NotebookEdit': {
				this.log.add({kind: 'wrote', path: text(input['notebook_path'])}, at);
				break;
			}

			case 'ExitPlanMode': {
				const file = text(detail['filePath']);
				if (file) this.log.add({kind: 'wrote', path: file}, at);
				break;
			}

			case 'TodoWrite': {
				this.log.progress = records(input['todos']).map(todo => ({
					title: text(todo['content']),
					status: progressStatus(todo['status']),
				}));
				break;
			}

			case 'TaskCreate': {
				const created = isRecord(detail['task'])
					? text(detail['task']['id'])
					: '';
				const task = created || /#(\w+)/.exec(output)?.[1];
				if (task) {
					this.tasks.set(task, {
						title: text(input['subject']),
						status: 'pending',
					});
					this.listTasks();
				}

				break;
			}

			case 'TaskUpdate': {
				const task = this.tasks.get(text(input['taskId']));
				if (!task) break;
				if (input['status'] === 'deleted')
					this.tasks.delete(text(input['taskId']));
				else if (input['status']) task.status = progressStatus(input['status']);
				if (input['subject']) task.title = text(input['subject']);
				this.listTasks();
				break;
			}

			case 'CronCreate': {
				this.timer({...input, id: detail['id']});
				break;
			}

			case 'CronDelete': {
				this.log.timers.delete(text(input['id']));
				break;
			}

			default: {
				break;
			}
		}
	}

	private listTasks(): void {
		this.log.progress = [...this.tasks.values()].map(task => ({...task}));
	}

	private timer(timer: Record<string, unknown>): void {
		const id = text(timer['id']);
		if (!id) return;
		const once = timer['recurring'] === false ? ' (once)' : '';
		this.log.timers.set(id, {
			id,
			when: `cron ${text(timer['cron'])}${once}`,
			prompt: text(timer['prompt']),
		});
	}

	private queue(entry: Record<string, unknown>): void {
		const content = text(entry['content']);
		switch (entry['operation']) {
			case 'enqueue': {
				this.queued.push(content);
				break;
			}

			case 'dequeue': {
				this.queued.shift();
				break;
			}

			case 'remove': {
				const index = content ? this.queued.indexOf(content) : 0;
				if (index !== -1) this.queued.splice(index, 1);
				break;
			}

			case 'popAll': {
				this.queued = [];
				break;
			}

			default: {
				break;
			}
		}
	}
}
