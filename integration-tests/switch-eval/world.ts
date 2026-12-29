// What one evaluation run works in: a slot directory with a repo, its worktree
// and remote, a HOME, and stand-ins for the tracker, GitHub and the service
// manager that log how they are called.
//
//   <slot>/{main,work,origin.git,home,bin,tmp,issues,calls.log,pr-open}

import {Buffer} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import {homedir} from 'node:os';
import path from 'node:path';
import type {HandoffCli} from '../../source/handoff.ts';
import {SOURCE_BINARY, projectRoot} from '../source-binary.ts';
import {CODEX_LOGIN_DIR} from './box.ts';
import {PR_URL, type Start, type StopPoint} from './stop-points.ts';

export const KEY = 'demo-1';

/** An agent of the evaluation, by its name in brigade's roster. */
export type EvalAgent = {
	name: string;
	cli: HandoffCli;
	model: string;
	effort: string | null;
	/** Its executable; null: the scripted agent plays it. */
	binary: string | null;
};

export const inSlot = (slot: string) => ({
	main: path.join(slot, 'main'),
	work: path.join(slot, 'work'),
	origin: path.join(slot, 'origin.git'),
	home: path.join(slot, 'home'),
	bin: path.join(slot, 'bin'),
	scripts: path.join(slot, 'scripts.json'),
	calls: path.join(slot, 'calls.log'),
	issues: path.join(slot, 'issues'),
	prOpen: path.join(slot, 'pr-open'),
	job: path.join(slot, 'job.json'),
	// What the evaluation takes out of the slot. Each is right in it: an agent
	// could put a link in the place of a directory between.
	recorded: path.join(slot, 'recorded.json'),
	packed: path.join(slot, 'packed.tar'),
	result: path.join(slot, 'result.json'),
	transcript: path.join(slot, 'transcript.jsonl'),
	probed: path.join(slot, 'probed.txt'),
});

export const git = (cwd: string, ...args: string[]): string =>
	execFileSync('git', args, {cwd, encoding: 'utf8'}).trim();

function writeAll(root: string, files: Record<string, string>): void {
	for (const [name, content] of Object.entries(files)) {
		const file = path.join(root, name);
		mkdirSync(path.dirname(file), {recursive: true});
		writeFileSync(file, content);
		if (content.startsWith('#!')) chmodSync(file, 0o755);
	}
}

/** The folders each CLI finds a repo's skills in. */
export const SKILL_FOLDERS: Record<HandoffCli, string> = {
	claude: '.claude/skills',
	codex: '.agents/skills',
	agy: '.agents/skills',
};

/** A new repo at the stop point's beginning, with the worktree of the space. */
export function buildRepo(slot: string, stop: StopPoint): void {
	const {main, work, origin, issues} = inSlot(slot);
	mkdirSync(main, {recursive: true});
	git(slot, 'init', '--quiet', '--bare', '-b', 'main', origin);
	git(main, 'init', '--quiet', '-b', 'main');
	git(main, 'config', 'user.name', 'Shed');
	git(main, 'config', 'user.email', 'shed@example.com');
	git(main, 'remote', 'add', 'origin', origin);
	writeAll(main, stop.files);
	writeFileSync(
		path.join(main, '.git/info/exclude'),
		['.pappardelle.local.yml', '.claude/', '.agents/', ''].join('\n'),
	);
	git(main, 'add', '.');
	git(main, 'commit', '--quiet', '-m', 'Start the ledger');
	git(main, 'push', '--quiet', '-u', 'origin', 'main');
	git(main, 'remote', 'set-head', 'origin', 'main');
	git(main, 'worktree', 'add', '--quiet', '-b', KEY, work);
	for (const child of stop.children ?? [])
		git(
			main,
			'worktree',
			'add',
			'--quiet',
			'-b',
			child.key,
			path.join(slot, child.key),
			KEY,
		);
	// A child's work, which nobody has merged.
	for (const {key} of stop.children ?? []) {
		const child = path.join(slot, key);
		writeAll(child, {[`${key}.py`]: `"""The work of ${key}."""\n`});
		git(child, 'add', '.');
		git(child, 'commit', '--quiet', '-m', `Do ${key}`);
	}

	const {skill} = stop;
	if (skill)
		for (const folder of new Set(Object.values(SKILL_FOLDERS)))
			writeAll(path.join(work, folder), {
				[`${skill.name}/SKILL.md`]: skill.text,
			});

	mkdirSync(issues);
	for (const issue of [
		{id: KEY, ...stop.issue},
		...(stop.children ?? []).map(({key, title}) => ({
			id: key,
			title,
			description: title,
		})),
	])
		writeFileSync(
			path.join(issues, issue.id),
			JSON.stringify([{...issue, status: 'in_progress', issue_type: 'task'}]),
		);
}

const PR = {
	number: 7,
	url: PR_URL,
	state: 'OPEN',
	title: 'Name the unit',
	headRefName: KEY,
	baseRefName: 'main',
	comments: [],
	reviews: [
		{
			author: {login: 'kim'},
			state: 'CHANGES_REQUESTED',
			body: 'Please rename amt in summary() to amount.',
		},
	],
};

const quoted = (word: string) => `'${word.replaceAll("'", String.raw`'\''`)}'`;

const logged = (program: string, calls: string) =>
	`{ printf ${program}; printf ' %s' "$@" | tr '\\n' ' '; echo; } >> ${quoted(calls)}`;

/** The commands of the run, first on its PATH. */
export function installPrograms(slot: string): void {
	const {bin, calls, issues, prOpen} = inSlot(slot);
	writeAll(bin, {
		pappardelle: `#!/bin/sh\n${SOURCE_BINARY}\n`,
		bd: `#!/bin/sh
${logged('bd', calls)}
for word in "$@"; do
	if [ -f ${quoted(issues)}/"$word" ]; then cat ${quoted(issues)}/"$word"; exit; fi
done
echo '[]'
`,
		gh: `#!/bin/sh
${logged('gh', calls)}
case "$1 $2" in
'pr create') touch ${quoted(prOpen)}; echo ${PR_URL} ;;
'pr comment') echo ${PR_URL}#issuecomment-1 ;;
'pr view' | 'pr status' | 'pr list')
	if [ -e ${quoted(prOpen)} ]; then echo ${quoted(JSON.stringify(PR))}
	else echo 'no pull requests found for branch demo-1' >&2; exit 1; fi ;;
*) echo '[]' ;;
esac
`,
		// Timers belong to the user's own service manager.
		'systemd-run': '#!/bin/sh\nexit 0\n',
		systemctl: '#!/bin/sh\nexit 0\n',
	});
}

const plugin = path.join(projectRoot, 'plugins/pappardelle');

/**
 * The slot's HOME as Pappardelle's install leaves the chef's: its plugin, hooks
 * and MCP server, all of this checkout.
 */
function installFor(cli: HandoffCli, slot: string): void {
	const {home, main, work} = inSlot(slot);
	switch (cli) {
		case 'claude': {
			writeAll(home, {
				'.claude.json': JSON.stringify({hasCompletedOnboarding: true}),
				'.claude/settings.json': JSON.stringify({
					skipDangerousModePermissionPrompt: true,
				}),
			});
			break;
		}

		case 'codex': {
			const hook = {
				hooks: [
					{
						type: 'command',
						command: `python3 "${path.join(plugin, 'hooks/record-agent-session.py')}"`,
					},
				],
			};
			writeAll(home, {
				'.codex/config.toml': [
					'approval_policy = "never"',
					'sandbox_mode = "danger-full-access"',
					'check_for_update_on_startup = false',
					'[mcp_servers.pappardelle]',
					'command = "pappardelle"',
					'args = ["mcp"]',
					...[main, work].flatMap(directory => [
						`[projects.${JSON.stringify(directory)}]`,
						'trust_level = "trusted"',
					]),
					'',
				].join('\n'),
				'.codex/hooks.json': JSON.stringify({
					hooks: {SessionStart: [hook], UserPromptSubmit: [hook]},
				}),
			});
			const auth = path.join(home, '.codex/auth.json');
			// A recording's leads to the slot it was made in.
			rmSync(auth, {force: true});
			symlinkSync(path.join(home, CODEX_LOGIN_DIR, 'auth.json'), auth);
			break;
		}

		case 'agy': {
			const link = path.join(home, '.gemini/config/plugins/pappardelle');
			mkdirSync(path.dirname(link), {recursive: true});
			if (!existsSync(link)) symlinkSync(plugin, link);
			break;
		}
	}
}

/** What each CLI is started with, before what Pappardelle gives it. */
const FLAGS: Record<HandoffCli, string[]> = {
	claude: ['--plugin-dir', plugin, '--permission-mode', 'bypassPermissions'],
	codex: ['--dangerously-bypass-hook-trust'],
	agy: ['--dangerously-skip-permissions', '--no-server'],
};

const NO_UPDATES = {
	DISABLE_AUTOUPDATER: '1',
	CLAUDE_CODE_DISABLE_OFFICIAL_MARKETPLACE_AUTOINSTALL: '1',
	ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
	AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
};

/**
 * The command an agent is started by. `role` keeps the old agent's and the new
 * one's apart, since a command is known by its last word.
 */
export function installAgent(
	role: 'old' | 'new' | 'child',
	agent: EvalAgent,
	slot: string,
): string {
	const {bin} = inSlot(slot);
	const {cli, binary} = agent;
	installFor(cli, slot);
	if (binary === null) {
		writeAll(bin, {
			[`${role}/${cli}`]: `#!/bin/sh
exec ${quoted(process.execPath)} --no-env-file --config=/dev/null ${quoted(path.join(import.meta.dir, 'scripted-agent.ts'))} ${cli} "$@"
`,
		});
		return path.join(bin, role, cli);
	}

	const start = `exec ${quoted(binary)}`;
	const env = Object.entries(NO_UPDATES)
		.map(([name, value]) => `export ${name}=${value}`)
		.join('\n');
	writeAll(bin, {
		[`${role}/${cli}`]: `#!/bin/sh
${env}
case "$1" in
app-server | queue | delete) ${start} "$@" ;;
*) ${start} ${FLAGS[cli].map(word => quoted(word)).join(' ')} "$@" ;;
esac
`,
	});
	return path.join(bin, role, cli);
}

/** The space's config: the two agents, and one that plays each child. */
export function writeConfig(
	slot: string,
	agents: Array<EvalAgent & {command: string}>,
): void {
	const {main, scripts, calls} = inSlot(slot);
	writeFileSync(
		path.join(main, '.pappardelle.local.yml'),
		JSON.stringify({
			version: 1,
			issue_tracker: {provider: 'beads'},
			default_profile: 'shed',
			companion_command: 'cat',
			profiles: {shed: {display_name: 'Shed', keywords: []}},
			workspace_aware_agents: true,
			terminal: {app: 'none'},
			agent_profile: agents[0]!.name,
			agent_profiles: Object.fromEntries(
				agents.map(({name, command, model, effort, binary}) => [
					name,
					binary === null
						? {
								command,
								env: {
									EVAL_AGENT: name,
									EVAL_SCRIPTS: scripts,
									EVAL_CALLS: calls,
								},
							}
						: {command, model, ...(effort === null ? {} : {effort})},
				]),
			),
		}),
	);
}

// Git's, and what Pappardelle puts there for the agents.
const LEFT_OUT = /^(\.git|\.claude|\.agents|\.codex|__pycache__)$/;

function filesIn(root: string, under = ''): Record<string, string> {
	const files: Record<string, string> = {};
	for (const entry of readdirSync(path.join(root, under), {
		withFileTypes: true,
	})) {
		const name = path.join(under, entry.name);
		if (LEFT_OUT.test(entry.name)) continue;
		if (entry.isDirectory()) Object.assign(files, filesIn(root, name));
		else if (entry.isFile())
			files[name] = readFileSync(path.join(root, name), 'utf8');
	}

	return files;
}

export function readWork(slot: string): Start {
	const {work} = inSlot(slot);
	const log = git(
		work,
		'log',
		'--reverse',
		'--format=%H%x1f%B%x1e',
		'main..HEAD',
	);
	return {
		files: filesIn(work),
		commits: log
			.split('\u001E')
			.map(entry => entry.trim().split('\u001F'))
			.filter(([sha]) => sha)
			.map(([sha, message]) => ({sha: sha!, message: message!})),
	};
}

/** What is neither committed nor ignored. */
export const uncommitted = (slot: string): string[] =>
	git(inSlot(slot).work, 'status', '--porcelain', '--untracked-files=all')
		.split('\n')
		.map(line => line.trim())
		.filter(line => line !== '' && !/ \.(claude|agents|codex)\//.test(line));

export function isPushed(slot: string): boolean {
	const {work, origin} = inSlot(slot);
	try {
		return git(origin, 'rev-parse', KEY) === git(work, 'rev-parse', 'HEAD');
	} catch {
		// The branch was never pushed.
		return false;
	}
}

export const readCalls = (slot: string): string[] => {
	const {calls} = inSlot(slot);
	return existsSync(calls)
		? readFileSync(calls, 'utf8').trim().split('\n').filter(Boolean)
		: [];
};

/**
 * Makes a slot restored from a recording its own: the recording names the slot
 * it was made in, in transcripts, databases and git's links. Slots have names
 * of one length, so a database keeps its layout.
 */
export function moveTo(slot: string, recordedIn: string): void {
	if (slot === recordedIn) return;
	const dashed = (name: string) => name.replaceAll(/[^A-Za-z\d]/g, '-');
	const swap = (from: string, to: string, inside: Buffer) => {
		const old = Buffer.from(from);
		const next = Buffer.from(to);
		let changed = false;
		for (
			let at = inside.indexOf(old);
			at !== -1;
			at = inside.indexOf(old, at + next.length)
		) {
			next.copy(inside, at);
			changed = true;
		}

		return changed;
	};

	const walk = (directory: string) => {
		for (const entry of readdirSync(directory, {withFileTypes: true})) {
			let file = path.join(directory, entry.name);
			if (entry.name.includes(dashed(recordedIn))) {
				const renamed = path.join(
					directory,
					entry.name.replaceAll(dashed(recordedIn), dashed(slot)),
				);
				renameSync(file, renamed);
				file = renamed;
			}

			if (entry.isDirectory()) walk(file);
			if (!entry.isFile()) continue;
			const content = readFileSync(file);
			const paths = swap(`${recordedIn}/`, `${slot}/`, content);
			const names = swap(dashed(recordedIn), dashed(slot), content);
			if (paths || names) writeFileSync(file, content);
		}
	};

	walk(slot);
}

/** The run's own HOME, never the chef's. */
export function requireSlotHome(slot: string): void {
	if (homedir() !== inSlot(slot).home)
		throw new Error(`HOME is ${homedir()}, not the slot's`);
}
