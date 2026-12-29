import {expect, test} from 'bun:test';
import {conversationNames, latestSession} from './shared-conversation.ts';

const shares = (from: string) => ({
	account: 'claude',
	from,
	sharesAccount: true,
});

test('an old profile and the roster agents in its place share a conversation, on one account only', () => {
	const launches = new Map([
		['opus', shares('mine')],
		['opus:high', shares('mine')],
		['sol', {account: 'codex-2', from: 'codex', sharesAccount: false}],
	]);
	for (const name of ['mine', 'opus', 'opus:high'])
		expect(conversationNames(name, launches)).toStrictEqual(
			new Set(['mine', 'opus', 'opus:high']),
		);
	expect(conversationNames('codex', launches)).toStrictEqual(
		new Set(['codex']),
	);
});

test('the session that started last is the shared conversation', () => {
	const at = (sessionId: string, seconds: number) => ({
		sessionId,
		pid: null,
		started: new Date(seconds * 1000).toISOString(),
	});
	const sessions = new Map([
		['mine', at('newer', 20)],
		['opus', at('older', 10)],
		['sol', at('newest', 30)],
	]);
	expect(latestSession(new Set(['mine', 'opus']), sessions)).toBe('newer');
	expect(latestSession(new Set(['neon']), sessions)).toBeUndefined();
});
