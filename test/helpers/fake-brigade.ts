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

type Given = {
	capacity?: unknown;
	agents?: unknown;
	runs?: unknown;
	body?: string;
};

type Route = {
	account: string;
	harness: string;
	model: string;
	effort?: string;
	efforts: string[];
};

/** How brigade 0.23.0 hands each harness its model and effort. */
const MODEL_FLAGS: Record<string, {model: string; effort: string}> = {
	claude: {model: '--model', effort: '--effort '},
	agy: {model: '--model', effort: '--effort '},
	codex: {model: '-m', effort: '-c model_reasoning_effort='},
};

/**
 * `brigade open` as 0.23.0 has it: the harness found on PATH takes its place,
 * on the route's model and effort and with FAKE_BRIGADE_ACCOUNT set, and what
 * can't open is refused before anything starts.
 */
function openVerb(report: unknown): string {
	const {agents} = report as {agents: Array<{name: string; routes: Route[]}>};
	const accounts = new Set(
		agents.flatMap(({routes}) => routes.map(({account}) => account)),
	);
	const route = (name: string, {account, ...on}: Route, first: boolean) => {
		const flags = MODEL_FLAGS[on.harness]!;
		return `${first ? `'${name}/' | ` : ''}'${name}/${account}')
	export FAKE_BRIGADE_ACCOUNT='${account}'
	effort=\${effort:-${on.effort ?? ''}}
	case " ${on.efforts.join(' ')}  " in *" $effort "*) ;; *) refuse "${name} takes effort ${on.efforts.join(', ')} in ${on.harness}" ;; esac
	exec ${on.harness} ${flags.model} '${on.model}' \${effort:+${flags.effort}"$effort"} "$@" ;;`;
	};

	return `refuse() { echo "brigade: $1" >&2; exit 1; }
usage() { echo "error: $1" >&2; exit 2; }
shift
[ "$1" = --help ] && { echo "Usage: brigade open [OPTIONS] <AGENT> [-- <ARGS>...]"; exit 0; }
agent=$1 account= effort=
shift
while [ $# -gt 0 ]; do
	case $1 in
	--account) account=$2; shift 2 ;;
	--effort) effort=$2; shift 2 ;;
	--) shift; break ;;
	*) usage "unexpected argument '$1' found" ;;
	esac
done
case $effort in '' | low | medium | high | xhigh | max | ultra) ;; *) usage "invalid value '$effort' for '--effort <EFFORT>'" ;; esac
case $agent in ${agents.map(({name}) => name).join(' | ')}) ;; *) refuse "no agent \\\`$agent\\\` in the roster" ;; esac
case $account in '' | ${[...accounts].join(' | ')}) ;; *) refuse "no account \\\`$account\\\`" ;; esac
case $agent/$account in
${agents.flatMap(({name, routes}) => routes.map((on, at) => route(name, on, at === 0))).join('\n')}
*) refuse "the $account account doesn't offer $agent" ;;
esac`;
}

/**
 * A `brigade` that prints `capacity`, `agents` and `runs` for the verb it is
 * given: JSON for an object, the text as it is for a string; and opens the
 * agents. `body` runs in place of all that.
 */
export const fakeBrigade = (given: Given = {}): FakeBrigade =>
	fakeBrigadeIn(tempDir('pappardelle-brigade-'), given);

/** A fake brigade in a directory of the caller's, over the one it may already have there. */
export function fakeBrigadeIn(bin: string, given: Given = {}): FakeBrigade {
	const calls = path.join(bin, 'brigade-calls');
	fs.mkdirSync(calls, {recursive: true});
	const {
		capacity = capacityReport(),
		agents = agentsReport(),
		runs = [],
	} = given;
	for (const [verb, printed] of Object.entries({capacity, agents, runs}))
		fs.writeFileSync(
			path.join(bin, `brigade-${verb}.json`),
			typeof printed === 'string' ? printed : JSON.stringify(printed),
		);
	const script = path.join(bin, 'brigade');
	fs.writeFileSync(
		script,
		`#!/bin/sh
call=$(mktemp -d '${bin}/call-XXXXXX')
echo "$*" > "$call/args"
pwd -P > "$call/cwd"
env > "$call/env"
mv "$call" '${calls}/'
${
	given.body ??
	`if [ "$1" = open ]; then
${typeof agents === 'string' ? 'exit 1' : openVerb(agents)}
fi
cat "${bin}/brigade-$1.json"`
}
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
