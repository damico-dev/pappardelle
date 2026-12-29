// What an agent's transcript says happened, in one shape for every CLI, so a
// handoff is built the same way from each of them.

import {createReadStream} from 'node:fs';
import {createInterface} from 'node:readline';
import {isRecord} from './is-record.ts';
import {FROM_PAPPARDELLE} from './question-relays.ts';

export type AskedQuestion = {
	question: string;
	options: string[];
	/** Null: not answered, dismissed, or answered where the transcript doesn't say. */
	answer: string | null;
};

export type ProgressStep = {
	title: string;
	status: 'pending' | 'in_progress' | 'completed';
};

/** A timer the agent set inside its own session, which ends with it. */
export type SessionTimer = {id: string; when: string; prompt: string};

export type ConversationEvent =
	/** `from` null: the person at the agent's input box. Else the agent or program that sent it. */
	| {kind: 'told'; from: string | null; text: string}
	| {kind: 'replied'; text: string}
	/** What the CLI kept of the conversation when it compacted it. */
	| {kind: 'summary'; text: string}
	| {
			kind: 'ran';
			command: string;
			/** `unfinished`: no result was recorded; `background`: it was still running. */
			outcome: 'ok' | 'failed' | 'unfinished' | 'background';
			exitCode: number | null;
			output: string;
	  }
	| {kind: 'wrote'; path: string}
	| {kind: 'asked'; questions: AskedQuestion[]}
	/** `file`: its SKILL.md, once the transcript names it. */
	| {kind: 'skill'; name: string; args: string; file: string | null}
	| {kind: 'linked-pr'; url: string}
	| {kind: 'interrupted'};

export type TimedEvent = ConversationEvent & {
	/** ISO time, or null where the transcript has none. */
	at: string | null;
};

export type Conversation = {
	events: TimedEvent[];
	/** The latest state of the agent's own progress list. */
	progress: ProgressStep[];
	timers: SessionTimer[];
	/** Messages the CLI took and had not given the agent yet. */
	undelivered: string[];
};

/** Takes a transcript's entries in order and tells what they say. */
export interface TranscriptReader {
	entry(entry: Record<string, unknown>): void;
	finish(): Conversation;
}

/**
 * Feeds a JSONL transcript to `reader`. A line that isn't a JSON object is
 * skipped: a CLI that was killed can leave its last one cut short.
 * `endByte`: stop there, for a transcript another one continues from.
 */
export async function readTranscript(
	file: string,
	reader: Pick<TranscriptReader, 'entry'>,
	{endByte}: {endByte?: number} = {},
): Promise<void> {
	if (endByte === 0) return;
	const lines = createInterface({
		input: createReadStream(file, {
			encoding: 'utf8',
			...(endByte === undefined ? {} : {end: endByte - 1}),
		}),
		crlfDelay: Infinity,
	});
	for await (const line of lines) {
		if (line === '') continue;
		let entry: unknown;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}

		if (isRecord(entry)) reader.entry(entry);
	}
}

const SPACE_MESSAGE =
	/^\[from @?([^\]\s]+)\]\s*([\s\S]*?)(?:\s*\(reply to @\S+ with space_message\))?$/;
const SKILL_CALL = /^[/$]([a-z\d][\w:-]*)(?:\s+([\s\S]*))?$/i;

/**
 * What a message to the agent is: another agent's or Pappardelle's own by its
 * `[from @KEY]` tag, else the person's. One that invokes a skill is both.
 */
export function toldEvents(text: string): ConversationEvent[] {
	const trimmed = text.trim();
	if (trimmed === '') return [];
	const message = SPACE_MESSAGE.exec(trimmed);
	if (message)
		return [{kind: 'told', from: message[1]!, text: message[2]!.trim()}];
	const told: ConversationEvent = {kind: 'told', from: null, text: trimmed};
	const skill = SKILL_CALL.exec(trimmed);
	// A switch's own words follow the skill a station chef is started on.
	const note = trimmed.indexOf(`${FROM_PAPPARDELLE} `);
	if (skill && note > 0)
		return [trimmed.slice(0, note), trimmed.slice(note)].flatMap(part =>
			toldEvents(part),
		);
	return skill
		? [
				told,
				{
					kind: 'skill',
					name: skill[1]!,
					args: skill[2]?.trim() ?? '',
					file: null,
				},
			]
		: [told];
}

export function progressStatus(value: unknown): ProgressStep['status'] {
	// Agy says done.
	if (value === 'completed' || value === 'done') return 'completed';
	return value === 'in_progress' ? value : 'pending';
}

/** The events of a conversation, with the lookups the readers share. */
export class EventLog {
	readonly events: TimedEvent[] = [];
	progress: ProgressStep[] = [];
	readonly timers = new Map<string, SessionTimer>();

	add(event: ConversationEvent, at: string | null): TimedEvent {
		const timed = {...event, at};
		this.events.push(timed);
		return timed;
	}

	told(message: string, at: string | null): void {
		for (const event of toldEvents(message)) this.add(event, at);
	}

	/** The transcript shows a skill's text: the last call of it, or a call of its own. */
	skillLoaded(name: string, file: string, at: string | null): void {
		const called = this.events.findLast(
			event =>
				event.kind === 'skill' &&
				// A plugin's skill is called as `plugin:skill`.
				(event.name === name || event.name.endsWith(`:${name}`)),
		);
		if (called?.kind === 'skill') called.file ??= file;
		else this.add({kind: 'skill', name, args: '', file}, at);
	}

	conversation(undelivered: string[]): Conversation {
		return {
			events: this.events,
			progress: this.progress,
			timers: [...this.timers.values()],
			undelivered,
		};
	}
}
