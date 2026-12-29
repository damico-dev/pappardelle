import {expect, test} from 'bun:test';
import {tmuxRefused} from '../test/helpers/process-outcome.ts';
import {failureOnTarget} from './tmux-send.ts';

test('an agent tmux has no target for is gone, and any other refusal is a failure', () => {
	for (const said of [
		"can't find session: agent-repo-A",
		'no current target',
		'no server running on /tmp/socket',
	])
		expect(failureOnTarget(tmuxRefused(`${said}\n`))).toEqual({
			kind: 'no-session',
		});
	expect(failureOnTarget(tmuxRefused('not a terminal\n')).kind).toBe('failed');
});
