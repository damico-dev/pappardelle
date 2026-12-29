import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import {untilSeen} from './program-status-harness.ts';

/** Starts a Rex server of a check's own under `root`, points REX_SERVER at it and gives its pid. */
export async function startRexServer(root: string): Promise<number> {
	const socket = path.join(root, 'rex.sock');
	process.env['REX_SERVER'] = `unix://${socket}`;
	const pidFile = path.join(root, 'rex.pid');
	// An orphan, as a user's is: the agents' hooks look for the shell that
	// started the agent, and would find the check's own above the server.
	execFileSync(
		'setsid',
		[
			'--fork',
			'sh',
			'-c',
			'echo $$ > "$1"; shift; exec "$@"',
			'sh',
			pidFile,
			'rex',
			'server',
			'run',
			'--listen',
			`unix://${socket}`,
			'--config',
			path.join(root, 'init.lua'),
			'--state-dir',
			path.join(root, 'rex-state'),
			'--log-level=error',
		],
		{stdio: 'ignore'},
	);
	await untilSeen(() => existsSync(socket), Boolean, 'the Rex server starts');
	return Number(readFileSync(pidFile, 'utf8'));
}
