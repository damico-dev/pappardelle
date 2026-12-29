// Ending a thread that Codex's daemon runs, against a fake daemon.

import path from 'node:path';
import {expect, test} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {tempDir} from '../test/helpers/temp-dir.ts';
import {endThread} from './codex-app-server.ts';

type Request = {id?: number; method: string; params: Record<string, unknown>};

/** A daemon with one thread mid-turn and one message queued behind it. */
function daemon({interruptible = true} = {}) {
	const socket = path.join(tempDir('codex-'), 's.sock');
	const changed: string[] = [];
	const queue = [{id: 'q1', input: [{type: 'text', text: 'then rebase'}]}];
	let running = true;
	const answers: Record<string, (params: Request['params']) => unknown> = {
		'thread/loaded/list': () => ({data: ['mine']}),
		'thread/queue/list': () => ({data: [...queue]}),
		'thread/queue/delete'({queuedSubmissionId}) {
			changed.push(`unqueue ${String(queuedSubmissionId)}`);
			queue.pop();
		},
		'thread/turns/list': () => ({
			data: [{id: 't1', status: running ? 'inProgress' : 'interrupted'}],
		}),
		'turn/interrupt'({turnId}) {
			changed.push(`interrupt ${String(turnId)}`);
			running = !interruptible;
		},
		'thread/backgroundTerminals/clean'() {
			changed.push('clean');
		},
	};
	const server = Bun.serve({
		unix: socket,
		fetch: (request, server) =>
			server.upgrade(request)
				? undefined
				: new Response('no upgrade', {status: 400}),
		websocket: {
			message(ws, message) {
				const {id, method, params} = JSON.parse(String(message)) as Request;
				if (id === undefined) return;
				const result = answers[method]?.(params) ?? {};
				ws.send(JSON.stringify({id, result}));
			},
		},
	});
	teardown(async () => server.stop(true));
	return {socket, changed};
}

test('a thread is ended with its queue emptied first, and the commands an interrupt leaves running last', async () => {
	const {socket, changed} = daemon();
	expect(await endThread(socket, 'mine', 2000)).toEqual({
		kind: 'ended',
		queued: ['then rebase'],
	});
	expect(changed).toEqual(['unqueue q1', 'interrupt t1', 'clean']);
});

test('a turn that will not end is reported, not taken for ended', async () => {
	const {socket} = daemon({interruptible: false});
	expect(await endThread(socket, 'mine', 300)).toMatchObject({
		kind: 'unavailable',
		// Out of the queue by now, so only this still has it.
		queued: ['then rebase'],
	});
});

test("a thread the daemon doesn't run is left to its own process", async () => {
	const {socket, changed} = daemon();
	expect(await endThread(socket, 'other', 2000)).toEqual({
		kind: 'not-in-daemon',
	});
	expect(changed).toEqual([]);
	expect(await endThread('/nowhere/s.sock', 'mine', 2000)).toEqual({
		kind: 'not-in-daemon',
	});
});
