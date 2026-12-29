// Codex's transcript, $CODEX_HOME/sessions/Y/M/D/rollout-<time>-<thread>.jsonl.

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

/** Where a forked thread's earlier turns are: its file holds only what came after. */
export type HistoryBase = {threadId: string; endByte: number};

const SKILL_TEXT = /<skill>\s*<name>([^<]+)<\/name>\s*<path>([^<]+)<\/path>/g;

function contentText(content: unknown): string {
	return records(content)
		.map(part => text(part['text']))
		.join('\n')
		.trim();
}

function parsedObject(json: unknown): Record<string, unknown> {
	try {
		const value: unknown = JSON.parse(text(json));
		return isRecord(value) ? value : {};
	} catch {
		return {};
	}
}

/** `["/usr/bin/zsh", "-lc", "bun test"]` is `bun test`. */
function commandLine(command: unknown): string {
	if (!Array.isArray(command)) return text(command);
	const words = command.map(word => text(word));
	return words.length === 3 && /^-l?c$/.test(words[1]!)
		? words[2]!
		: words.join(' ');
}

/** The thread a transcript's first entry says it continues, if it is a fork. */
export function historyBaseOf(
	first: Record<string, unknown>,
): HistoryBase | null {
	const meta = isRecord(first['payload']) ? first['payload'] : {};
	const base = meta['history_base'];
	if (first['type'] !== 'session_meta' || !isRecord(base)) return null;
	const threadId = text(base['thread_id']);
	const endByte = base['end_byte_offset'];
	return threadId && typeof endByte === 'number' ? {threadId, endByte} : null;
}

export class CodexTranscriptReader implements TranscriptReader {
	private readonly log = new EventLog();
	private readonly calls = new Map<
		string,
		| {kind: 'question'; ids: string[]; questions: AskedQuestion[]}
		| {kind: 'script'; code: string; at: string | null}
	>();

	entry(entry: Record<string, unknown>): void {
		const at = text(entry['timestamp']) || null;
		const payload = isRecord(entry['payload']) ? entry['payload'] : {};
		switch (entry['type']) {
			case 'event_msg': {
				if (payload['type'] === 'item_completed' && isRecord(payload['item']))
					this.item(payload['item'], at);
				else if (payload['type'] === 'turn_aborted')
					this.log.add({kind: 'interrupted'}, at);
				break;
			}

			case 'response_item': {
				this.response(payload, at);
				break;
			}

			case 'compacted': {
				const summary = text(payload['message']).trim();
				if (summary) this.log.add({kind: 'summary', text: summary}, at);
				break;
			}

			default: {
				break;
			}
		}
	}

	finish(): Conversation {
		// A command is recorded once it ends, so a script with no result is all
		// that shows one was still running.
		for (const call of this.calls.values())
			if (call.kind === 'script')
				this.log.add(
					{
						kind: 'ran',
						command: call.code,
						outcome: 'unfinished',
						exitCode: null,
						output: '',
					},
					call.at,
				);
		// Codex keeps its queued messages outside the transcript.
		return this.log.conversation([]);
	}

	private item(item: Record<string, unknown>, at: string | null): void {
		switch (item['type']) {
			case 'UserMessage': {
				this.log.told(contentText(item['content']), at);
				break;
			}

			case 'AgentMessage': {
				const said = contentText(item['content']);
				if (said) this.log.add({kind: 'replied', text: said}, at);
				break;
			}

			case 'CommandExecution': {
				const exitCode =
					typeof item['exit_code'] === 'number' ? item['exit_code'] : null;
				const event: ConversationEvent = {
					kind: 'ran',
					command: commandLine(item['command']),
					outcome:
						item['status'] === 'completed' && exitCode === 0 ? 'ok' : 'failed',
					exitCode,
					output: text(item['aggregated_output']).trim(),
				};
				this.log.add(event, at);
				break;
			}

			case 'FileChange': {
				if (item['status'] !== 'completed' || !isRecord(item['changes'])) break;
				for (const path of Object.keys(item['changes']))
					this.log.add({kind: 'wrote', path}, at);
				break;
			}

			default: {
				break;
			}
		}
	}

	private response(payload: Record<string, unknown>, at: string | null): void {
		const call = text(payload['call_id']);
		switch (payload['type']) {
			case 'message': {
				if (payload['role'] !== 'user') break;
				for (const [, name, file] of contentText(payload['content']).matchAll(
					SKILL_TEXT,
				))
					this.log.skillLoaded(name!, file!, at);
				break;
			}

			case 'custom_tool_call': {
				if (payload['name'] === 'exec')
					this.calls.set(call, {
						kind: 'script',
						code: text(payload['input']),
						at,
					});
				break;
			}

			case 'function_call': {
				this.functionCall(call, payload, at);
				break;
			}

			case 'custom_tool_call_output':
			case 'function_call_output': {
				const made = this.calls.get(call);
				this.calls.delete(call);
				if (made?.kind !== 'question') break;
				const {answers} = parsedObject(payload['output']);
				if (!isRecord(answers)) break;
				for (const [index, question] of made.questions.entries()) {
					const answer = answers[made.ids[index]!];
					const given = isRecord(answer) ? answer['answers'] : answer;
					question.answer =
						(Array.isArray(given) ? given.join(', ') : text(given)) || null;
				}

				break;
			}

			default: {
				break;
			}
		}
	}

	private functionCall(
		call: string,
		payload: Record<string, unknown>,
		at: string | null,
	): void {
		const input = parsedObject(payload['arguments']);
		switch (payload['name']) {
			case 'request_user_input':
			case 'request_user_input_async': {
				const asked = records(input['questions']);
				const questions = asked.map(question => ({
					question: text(question['question']) || text(question['title']),
					options: Array.isArray(question['options'])
						? question['options'].map(option =>
								isRecord(option) ? text(option['label']) : text(option),
							)
						: [],
					answer: null,
				}));
				this.log.add({kind: 'asked', questions}, at);
				this.calls.set(call, {
					kind: 'question',
					ids: asked.map(question => text(question['id'])),
					questions,
				});
				break;
			}

			case 'update_plan': {
				this.log.progress = records(input['plan']).map(step => ({
					title: text(step['step']),
					status: progressStatus(step['status']),
				}));
				break;
			}

			case 'exec_command': {
				this.calls.set(call, {kind: 'script', code: text(input['cmd']), at});
				break;
			}

			default: {
				break;
			}
		}
	}
}
