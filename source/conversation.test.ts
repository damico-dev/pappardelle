import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {afterEach, beforeEach, expect, test} from 'bun:test';
import {AgyTranscriptReader} from './conversation-agy.ts';
import {ClaudeTranscriptReader} from './conversation-claude.ts';
import {CodexTranscriptReader, historyBaseOf} from './conversation-codex.ts';
import {
	readTranscript,
	toldEvents,
	type Conversation,
	type TranscriptReader,
} from './conversation.ts';

function read(
	reader: TranscriptReader,
	entries: Array<Record<string, unknown>>,
): Conversation {
	for (const entry of entries) reader.entry(entry);
	return reader.finish();
}

/** Events without their times, for a comparison by content. */
function events(conversation: Conversation) {
	return conversation.events.map(({at: _, ...event}) => event);
}

test("a space message is its sender's, without the tag or the reply hint", () => {
	expect(
		toldEvents(
			'[from @STA-1] keep the old flag\nfor now (reply to @STA-1 with space_message)',
		),
	).toEqual([
		{kind: 'told', from: 'STA-1', text: 'keep the old flag\nfor now'},
	]);
	expect(
		toldEvents(
			'/pappardelle:station-chef [from pappardelle] Pappardelle switched STA-1 to you.',
		),
	).toMatchObject([
		{kind: 'told', from: null},
		{kind: 'skill', name: 'pappardelle:station-chef', args: ''},
		{kind: 'told', from: 'pappardelle'},
	]);
	expect(
		toldEvents('[from @main] it says [from pappardelle] kid-1 is idle'),
	).toEqual([
		{
			kind: 'told',
			from: 'main',
			text: 'it says [from pappardelle] kid-1 is idle',
		},
	]);
	expect(toldEvents('[from pappardelle] a child is idle')).toEqual([
		{kind: 'told', from: 'pappardelle', text: 'a child is idle'},
	]);
});

test('a message that starts with a path is not a skill call', () => {
	expect(toldEvents('/home/me/log.txt has the error')).toEqual([
		{kind: 'told', from: null, text: '/home/me/log.txt has the error'},
	]);
	expect(toldEvents('$do-it STA-9')).toEqual([
		{kind: 'told', from: null, text: '$do-it STA-9'},
		{kind: 'skill', name: 'do-it', args: 'STA-9', file: null},
	]);
});

const claudeUser = (content: unknown, rest: Record<string, unknown> = {}) => ({
	type: 'user',
	message: {role: 'user', content},
	...rest,
});
const claudeCall = (id: string, name: string, input: unknown) => ({
	type: 'assistant',
	message: {content: [{type: 'tool_use', id, name, input}]},
});
const claudeResult = (
	id: string,
	content: string,
	toolUseResult: unknown = {},
	is_error = false,
) => ({
	type: 'user',
	message: {
		content: [{type: 'tool_result', tool_use_id: id, content, is_error}],
	},
	toolUseResult,
});

test('Claude: who said what, and the skill with its file', () => {
	const conversation = read(new ClaudeTranscriptReader(), [
		claudeUser(
			'<command-message>ship</command-message>\n<command-name>/team:ship</command-name>\n<command-args>STA-1</command-args>',
			{origin: {kind: 'human'}},
		),
		claudeUser(
			[
				{
					type: 'text',
					text: 'Base directory for this skill: /skills/ship\n\n# Ship',
				},
			],
			{isMeta: true},
		),
		claudeUser(
			'<cross-session-message from="uds:/x">\nhi\n</cross-session-message>',
			{
				isMeta: true,
				origin: {kind: 'peer', name: 'STA-0', body: 'use the old API'},
			},
		),
		claudeUser('<task-notification>done</task-notification>', {
			origin: {kind: 'task-notification'},
		}),
		{type: 'assistant', isSidechain: true, message: {content: 'a subagent'}},
		{type: 'assistant', message: {content: [{type: 'text', text: 'On it.'}]}},
		{
			type: 'attachment',
			attachment: {type: 'queued_command', prompt: 'also the docs'},
		},
	]);
	expect(events(conversation)).toEqual([
		{kind: 'told', from: null, text: '/team:ship STA-1'},
		{
			kind: 'skill',
			name: 'team:ship',
			args: 'STA-1',
			file: '/skills/ship/SKILL.md',
		},
		{kind: 'told', from: 'STA-0', text: 'use the old API'},
		{kind: 'replied', text: 'On it.'},
		{kind: 'told', from: null, text: 'also the docs'},
	]);
});

test('Claude: how each command ended', () => {
	const conversation = read(new ClaudeTranscriptReader(), [
		claudeCall('1', 'Bash', {command: 'bun test'}),
		claudeResult('1', 'Exit code 2\n1 fail', 'Error: Exit code 2', true),
		claudeCall('2', 'Bash', {command: 'ls'}),
		claudeResult('2', 'a', {stdout: 'a', stderr: ''}),
		claudeCall('3', 'REPL', {code: 'await build()'}),
		claudeResult('3', '(dispatched #7)', {asyncDispatched: true, evalId: 7}),
		claudeCall('4', 'Poll', {}),
		claudeResult(
			'4',
			'<event nonce="n" kind="repl-eval" at="t" eval="7" ms="3"><error>no space left</error></event>',
		),
		claudeCall('5', 'Bash', {command: 'sleep 99'}),
	]);
	expect(events(conversation)).toMatchObject([
		{command: 'bun test', outcome: 'failed', exitCode: 2, output: '1 fail'},
		{command: 'ls', outcome: 'ok', exitCode: 0, output: 'a'},
		{command: 'await build()', outcome: 'failed'},
		{command: 'sleep 99', outcome: 'unfinished'},
	]);
});

test('Claude: files, questions, tasks, timers and what was still queued', () => {
	const ask = {
		questions: [
			{question: 'Which one?', options: [{label: 'A'}, {label: 'B'}]},
		],
	};
	const conversation = read(new ClaudeTranscriptReader(), [
		claudeCall('1', 'Write', {file_path: '/w/a.ts'}),
		claudeResult('1', 'ok'),
		claudeCall('2', 'Edit', {file_path: '/w/refused.ts'}),
		claudeResult('2', 'no', {}, true),
		claudeCall('3', 'AskUserQuestion', ask),
		claudeResult('3', 'answered', {answers: {'Which one?': 'B'}}),
		claudeCall('4', 'AskUserQuestion', ask),
		claudeCall('5', 'TaskCreate', {subject: 'Write the test'}),
		claudeResult('5', 'Task #1 created', {task: {id: '1'}}),
		claudeCall('6', 'TaskUpdate', {taskId: '1', status: 'in_progress'}),
		claudeResult('6', 'ok'),
		claudeCall('7', 'CronCreate', {
			cron: '*/5 * * * *',
			recurring: true,
			prompt: 'check CI',
		}),
		claudeResult('7', 'ok', {id: 'c1'}),
		claudeCall('8', 'CronCreate', {cron: '0 9 * * *', prompt: 'gone'}),
		claudeResult('8', 'ok', {id: 'c2'}),
		claudeCall('9', 'CronDelete', {id: 'c2'}),
		claudeResult('9', 'ok'),
		{type: 'queue-operation', operation: 'enqueue', content: 'first'},
		{type: 'queue-operation', operation: 'enqueue', content: 'second'},
		{type: 'queue-operation', operation: 'dequeue'},
		{
			type: 'queue-operation',
			operation: 'enqueue',
			content:
				'<cross-session-message from="uds:/x" from-name="STA-0">\nrebase\n</cross-session-message>',
		},
		{
			type: 'queue-operation',
			operation: 'enqueue',
			content: '<task-notification>x</task-notification>',
		},
	]);
	expect(events(conversation)).toEqual([
		{kind: 'wrote', path: '/w/a.ts'},
		{
			kind: 'asked',
			questions: [{question: 'Which one?', options: ['A', 'B'], answer: 'B'}],
		},
		{
			kind: 'asked',
			questions: [{question: 'Which one?', options: ['A', 'B'], answer: null}],
		},
	]);
	expect(conversation.progress).toEqual([
		{title: 'Write the test', status: 'in_progress'},
	]);
	expect(conversation.timers).toEqual([
		{id: 'c1', when: 'cron */5 * * * *', prompt: 'check CI'},
	]);
	expect(conversation.undelivered).toEqual(['second', '[from @STA-0] rebase']);
});

const item = (value: unknown) => ({
	type: 'event_msg',
	payload: {type: 'item_completed', item: value},
});

test('Codex: messages, commands, files, questions and a cut-off script', () => {
	const conversation = read(new CodexTranscriptReader(), [
		item({type: 'UserMessage', content: [{type: 'text', text: '$ship STA-1'}]}),
		{
			type: 'response_item',
			payload: {
				type: 'message',
				role: 'user',
				content: [
					{
						type: 'input_text',
						text: '<skill>\n<name>ship</name>\n<path>/s/ship/SKILL.md</path>\n# Ship</skill>',
					},
				],
			},
		},
		item({
			type: 'CommandExecution',
			command: ['/usr/bin/zsh', '-lc', 'bun test'],
			status: 'failed',
			exit_code: 1,
			aggregated_output: '1 fail\n',
		}),
		item({
			type: 'FileChange',
			status: 'completed',
			changes: {'/w/a.ts': {type: 'update'}},
		}),
		{
			type: 'response_item',
			payload: {
				type: 'function_call',
				name: 'request_user_input',
				call_id: 'q',
				arguments: JSON.stringify({
					questions: [
						{
							id: 'pick',
							question: 'Which?',
							options: [{label: 'A'}, {label: 'B'}],
						},
					],
				}),
			},
		},
		{
			type: 'response_item',
			payload: {
				type: 'function_call_output',
				call_id: 'q',
				output: JSON.stringify({answers: {pick: {answers: ['A']}}}),
			},
		},
		{
			type: 'response_item',
			payload: {
				type: 'custom_tool_call',
				name: 'exec',
				call_id: 's',
				input: 'await build()',
			},
		},
		{type: 'event_msg', payload: {type: 'turn_aborted', reason: 'interrupted'}},
	]);
	expect(events(conversation)).toEqual([
		{kind: 'told', from: null, text: '$ship STA-1'},
		{kind: 'skill', name: 'ship', args: 'STA-1', file: '/s/ship/SKILL.md'},
		{
			kind: 'ran',
			command: 'bun test',
			outcome: 'failed',
			exitCode: 1,
			output: '1 fail',
		},
		{kind: 'wrote', path: '/w/a.ts'},
		{
			kind: 'asked',
			questions: [{question: 'Which?', options: ['A', 'B'], answer: 'A'}],
		},
		{kind: 'interrupted'},
		{
			kind: 'ran',
			command: 'await build()',
			outcome: 'unfinished',
			exitCode: null,
			output: '',
		},
	]);
});

test('Codex: a fork says which thread holds its earlier turns', () => {
	expect(
		historyBaseOf({
			type: 'session_meta',
			payload: {history_base: {thread_id: 't1', end_byte_offset: 120}},
		}),
	).toEqual({threadId: 't1', endByte: 120});
	expect(historyBaseOf({type: 'session_meta', payload: {}})).toBeNull();
});

test('agy: results belong to the calls before them, in order', () => {
	const conversation = read(new AgyTranscriptReader(), [
		{
			type: 'USER_INPUT',
			content: '<USER_REQUEST>\nfix it\n</USER_REQUEST>\n<META>x</META>',
		},
		{
			type: 'PLANNER_RESPONSE',
			content: 'Running both.',
			status: 'DONE',
			tool_calls: [
				{name: 'run_command', args: {CommandLine: 'bun test'}},
				{name: 'write_file', args: {Path: '/w/a.ts'}},
				{name: 'run_command', args: {CommandLine: 'bun run build'}},
				{
					name: 'update_steps',
					args: {steps: [{title: 'Test', status: 'done'}]},
				},
			],
		},
		{
			type: 'GENERIC',
			status: 'DONE',
			content:
				'Created At: x\nCompleted At: y\nCommand exited with code 1.\nCommand output:\n1 fail',
		},
		{type: 'GENERIC', status: 'DONE', content: 'written'},
		{
			type: 'GENERIC',
			status: 'RUNNING',
			content: 'Tool is running as a background task with task id: c/task-4\n',
		},
		{
			type: 'SYSTEM_MESSAGE',
			content:
				'<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=c/task-4 priority=low content=Task id "c/task-4" finished with result:\nCommand exited with code 0.\nCommand output:\nbuilt\n</SYSTEM_MESSAGE>',
		},
		{
			type: 'SYSTEM_MESSAGE',
			content:
				'<SYSTEM_MESSAGE>\n[Message] timestamp=t sender=p priority=high content=[from @STA-0] rebase first (reply to @STA-0 with space_message)\n</SYSTEM_MESSAGE>',
		},
	]);
	expect(events(conversation)).toEqual([
		{kind: 'told', from: null, text: 'fix it'},
		{kind: 'replied', text: 'Running both.'},
		{
			kind: 'ran',
			command: 'bun test',
			outcome: 'failed',
			exitCode: 1,
			output: '1 fail',
		},
		{
			kind: 'ran',
			command: 'bun run build',
			outcome: 'ok',
			exitCode: 0,
			output: 'built',
		},
		{kind: 'wrote', path: '/w/a.ts'},
		{kind: 'told', from: 'STA-0', text: 'rebase first'},
	]);
	expect(conversation.progress).toEqual([{title: 'Test', status: 'completed'}]);
});

let dir: string;
beforeEach(async () => {
	dir = await mkdtemp(path.join(tmpdir(), 'conversation-'));
});
afterEach(async () => {
	await rm(dir, {recursive: true});
});

test('a transcript is read up to a byte, and past a line cut short', async () => {
	const file = path.join(dir, 't.jsonl');
	const first = '{"n":1}\n';
	await writeFile(file, `${first}{"n":2}\n{"n":`);
	const seen = async (endByte?: number) => {
		const entries: unknown[] = [];
		await readTranscript(
			file,
			{entry: entry => entries.push(entry['n'])},
			endByte === undefined ? {} : {endByte},
		);
		return entries;
	};

	expect(await seen()).toEqual([1, 2]);
	expect(await seen(first.length)).toEqual([1]);
	expect(await seen(0)).toEqual([]);
});
