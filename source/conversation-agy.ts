// agy's transcript,
// ~/.gemini/antigravity-cli/brain/<conversation>/.system_generated/logs/transcript_full.jsonl.

import {
	EventLog,
	progressStatus,
	records,
	text,
	toldEvents,
	type Conversation,
	type ConversationEvent,
	type TranscriptReader,
} from './conversation.ts';
import {isRecord} from './is-record.ts';
import {extractAgyUserText} from './space-state.ts';

type Ran = Extract<ConversationEvent, {kind: 'ran'}>;
type Pending = {
	name: string;
	args: Record<string, unknown>;
	event?: ConversationEvent;
};

const INBOX_MESSAGE =
	/\[Message\][^\n]*?\bcontent=([\s\S]*?)\n?<\/SYSTEM_MESSAGE>/;
const EXIT_CODE = /Command exited with code (\d+)/;
const TASK_STARTED = /background task with task id: (\S+)/;
const TASK_ENDED = /^Task id "([^"]+)" finished with result:\n?([\s\S]*)$/;
const RESULT_HEADER = /^(?:Created At|Completed At): .*\n?/gm;
const COMMAND_OUTPUT = /Command output:\n([\s\S]*)$/;

function settle(event: Ran, status: string, said: string): void {
	const exit = EXIT_CODE.exec(said);
	event.exitCode = exit ? Number(exit[1]) : null;
	event.output = (COMMAND_OUTPUT.exec(said)?.[1] ?? said).trim();
	event.outcome =
		status === 'RUNNING'
			? 'background'
			: status === 'DONE' && (event.exitCode ?? 0) === 0
				? 'ok'
				: 'failed';
}

export class AgyTranscriptReader implements TranscriptReader {
	private readonly log = new EventLog();
	/** The calls of the last response, whose results follow it in order. */
	private pending: Pending[] = [];
	private readonly background = new Map<string, Ran>();

	entry(entry: Record<string, unknown>): void {
		const at = text(entry['created_at']) || null;
		const content = text(entry['content']);
		switch (entry['type']) {
			case 'USER_INPUT': {
				this.log.told(extractAgyUserText(content) ?? '', at);
				break;
			}

			case 'SYSTEM_MESSAGE': {
				// The inbox also carries its own tasks and subagents, whose
				// messages have no space's tag.
				const message = INBOX_MESSAGE.exec(content)?.[1] ?? '';
				const ended = TASK_ENDED.exec(message);
				const task = ended && this.background.get(ended[1]!);
				if (task) settle(task, 'DONE', ended[2]!);
				for (const event of toldEvents(message))
					if (event.kind === 'told' && event.from !== null)
						this.log.add(event, at);
				break;
			}

			case 'CHECKPOINT': {
				if (content.trim())
					this.log.add({kind: 'summary', text: content.trim()}, at);
				break;
			}

			case 'PLANNER_RESPONSE': {
				if (content.trim())
					this.log.add({kind: 'replied', text: content.trim()}, at);
				if (entry['status'] === 'CANCELED')
					this.log.add({kind: 'interrupted'}, at);
				this.pending = records(entry['tool_calls']).map(call =>
					this.call(call, at),
				);
				break;
			}

			case 'GENERIC': {
				const call = this.pending.shift();
				if (call) this.result(call, text(entry['status']), content, at);
				break;
			}

			default: {
				break;
			}
		}
	}

	finish(): Conversation {
		return this.log.conversation([]);
	}

	private call(call: Record<string, unknown>, at: string | null): Pending {
		const name = text(call['name']);
		const args = isRecord(call['args']) ? call['args'] : {};
		if (name === 'run_command')
			return {
				name,
				args,
				event: this.log.add(
					{
						kind: 'ran',
						command: text(args['CommandLine']),
						outcome: 'unfinished',
						exitCode: null,
						output: '',
					},
					at,
				),
			};
		if (name === 'ask_question')
			return {
				name,
				args,
				event: this.log.add(
					{
						kind: 'asked',
						questions: records(args['questions']).map(question => ({
							question: text(question['question']),
							options: Array.isArray(question['options'])
								? question['options'].map(option => text(option))
								: [],
							answer: null,
						})),
					},
					at,
				),
			};
		if (name === 'update_steps')
			this.log.progress = records(args['steps']).map(step => ({
				title: text(step['title']),
				status: progressStatus(step['status']),
			}));
		return {name, args};
	}

	private result(
		{name, args, event}: Pending,
		status: string,
		content: string,
		at: string | null,
	): void {
		const said = content.replaceAll(RESULT_HEADER, '').trim();
		if (event?.kind === 'ran') {
			settle(event, status, said);
			const task = TASK_STARTED.exec(said);
			if (task && event.outcome === 'background')
				this.background.set(task[1]!, event);
			return;
		}

		if (status !== 'DONE') return;
		if (event?.kind === 'asked') {
			// One result answers every question, in agy's own words.
			for (const question of event.questions) question.answer = said || null;
			return;
		}

		if (name === 'write_file' || name === 'edit_file') {
			const path = text(args['Path']);
			if (path) this.log.add({kind: 'wrote', path}, at);
		}
	}
}
