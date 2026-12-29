import fs from 'node:fs';
import path from 'node:path';
import {tempDir} from './temp-dir.ts';
import {agentsReport, capacityReport} from './brigade-reports.ts';

export type FakeBrigade = {
	/** The script's directory, for a PATH. */
	bin: string;
	path: string;
	/** Each call so far: its arguments, directory and environment. */
	calls(): Array<{args: string; cwd: string; env: Record<string, string>}>;
};

/**
 * A `brigade` that prints `capacity`, `agents` and `runs` for the verb it is
 * given: JSON for an object, the text as it is for a string. `body` runs in
 * place of printing.
 */
export function fakeBrigade(
	given: {
		capacity?: unknown;
		agents?: unknown;
		runs?: unknown;
		body?: string;
	} = {},
): FakeBrigade {
	const bin = tempDir('pappardelle-brigade-');
	const calls = path.join(bin, 'calls');
	fs.mkdirSync(calls);
	const {
		capacity = capacityReport(),
		agents = agentsReport(),
		runs = [],
	} = given;
	for (const [verb, printed] of Object.entries({capacity, agents, runs}))
		fs.writeFileSync(
			path.join(bin, `${verb}.json`),
			typeof printed === 'string' ? printed : JSON.stringify(printed),
		);
	const script = path.join(bin, 'brigade');
	fs.writeFileSync(
		script,
		`#!/bin/sh
call=$(mktemp -d '${calls}/XXXXXX')
echo "$*" > "$call/args"
pwd -P > "$call/cwd"
env > "$call/env"
${given.body ?? `cat "${bin}/$1.json"`}
`,
		{mode: 0o755},
	);
	return {
		bin,
		path: script,
		calls: () =>
			fs.readdirSync(calls).map(name => {
				const read = (file: string) =>
					fs.readFileSync(path.join(calls, name, file), 'utf8').trim();
				return {
					args: read('args'),
					cwd: read('cwd'),
					env: Object.fromEntries(
						read('env')
							.split('\n')
							.map(line => {
								const at = line.indexOf('=');
								return [line.slice(0, at), line.slice(at + 1)];
							}),
					),
				};
			}),
	};
}
