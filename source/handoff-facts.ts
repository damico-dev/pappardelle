// Gathering a handoff's facts from what the agents, git, the tracker and
// Pappardelle left on disk. No model is called and nothing here is needed for
// the handoff to be made: what can't be read is named in it as a gap.

import {
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	rm,
	stat,
	writeFile,
} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {agyBrainDir} from './agent-endpoint.ts';
import {codexHome} from './codex-config.ts';
import type {ResolvedAgentProfile} from './config.ts';
import {AgyTranscriptReader} from './conversation-agy.ts';
import {ClaudeTranscriptReader} from './conversation-claude.ts';
import {CodexTranscriptReader, historyBaseOf} from './conversation-codex.ts';
import {
	readTranscript,
	type Conversation,
	type TranscriptReader,
} from './conversation.ts';
import {
	HANDOFF_PARTS,
	pagesOf,
	renderConversation,
	renderHandoff,
	type AgentPart,
	type HandoffCli,
	type HandoffFacts,
	type HandoffPart,
	type HandoffSkill,
} from './handoff.ts';
import {isRecord, records, text} from './is-record.ts';
import {readJsonFile} from './json-file.ts';
import {pathExists} from './path-exists.ts';
import {issueRead} from './providers/issue-read.ts';
import type {TrackerProviderName} from './providers/types.ts';
import {agentHome, profileSideCommand} from './side-command.ts';
import {
	processFailure,
	readProcess,
	runProcess,
	succeeded,
} from './subprocess.ts';
import type {Stint} from './agent-switch.ts';

/** Where a profile's CLI keeps its conversations and skills. */
export type CliHome = {
	cli: HandoffCli;
	/** Claude's config directory, CODEX_HOME, or agy's directory. */
	dir: string;
	/** The home directory, for the skills the CLIs share. */
	home: string;
};

export function cliHome(
	cli: HandoffCli,
	profile: Pick<ResolvedAgentProfile, 'command' | 'env'>,
	cwd: string,
): CliHome {
	const side = profileSideCommand(profile);
	const unset = new Set(side?.unset);
	const env: NodeJS.ProcessEnv = Object.fromEntries(
		Object.entries({...process.env, ...(side ?? profile).env}).filter(
			([name]) => !unset.has(name),
		),
	);
	const home = agentHome(env, cwd);
	switch (cli) {
		case 'claude': {
			const dir = env['CLAUDE_CONFIG_DIR'] || path.join(home, '.claude');
			return {cli, dir: path.resolve(cwd, dir), home};
		}

		case 'codex': {
			return {
				cli,
				dir: path.resolve(cwd, codexHome({...env, HOME: home})),
				home,
			};
		}

		case 'agy': {
			return {cli, dir: path.dirname(agyBrainDir(home)), home};
		}
	}
}

async function firstFile(files: readonly string[]): Promise<string | null> {
	for (const file of files) if (await pathExists(file)) return file;
	return null;
}

async function scan(cwd: string, pattern: string): Promise<string | null> {
	try {
		const found = new Bun.Glob(pattern).scan({
			cwd,
			absolute: true,
			dot: true,
			followSymlinks: true,
		});
		const {value, done} = await found[Symbol.asyncIterator]().next();
		return done ? null : value;
	} catch {
		// No such directory.
		return null;
	}
}

// An id goes into a path and a glob.
const SESSION_ID = /^[\w-]+$/;

/** The transcript of one conversation, or null when it isn't on disk. */
export async function transcriptOf(
	{cli, dir}: CliHome,
	sessionId: string,
): Promise<string | null> {
	if (!SESSION_ID.test(sessionId)) return null;
	switch (cli) {
		case 'claude': {
			return scan(path.join(dir, 'projects'), `*/${sessionId}.jsonl`);
		}

		case 'codex': {
			return scan(
				path.join(dir, 'sessions'),
				`**/rollout-*-${sessionId}.jsonl`,
			);
		}

		case 'agy': {
			const logs = path.join(
				dir,
				'brain',
				sessionId,
				'.system_generated',
				'logs',
			);
			return firstFile([
				path.join(logs, 'transcript_full.jsonl'),
				path.join(logs, 'transcript.jsonl'),
			]);
		}
	}
}

async function firstEntry(file: string): Promise<Record<string, unknown>> {
	let first: Record<string, unknown> | undefined;
	await readTranscript(file, {
		entry(entry) {
			first ??= entry;
		},
	});
	return first ?? {};
}

/** A Codex thread's transcript after those of the threads it was forked from. */
async function readCodex(
	home: CliHome,
	file: string,
	reader: TranscriptReader,
	endByte?: number,
	seen: ReadonlySet<string> = new Set(),
): Promise<void> {
	const base = historyBaseOf(await firstEntry(file));
	if (base && !seen.has(base.threadId)) {
		const earlier = await transcriptOf(home, base.threadId);
		if (earlier)
			await readCodex(
				home,
				earlier,
				reader,
				base.endByte,
				new Set([...seen, base.threadId]),
			);
	}

	await readTranscript(file, reader, {endByte});
}

/** agy's inbox: messages it had been handed and had not read. */
async function agyUndelivered(transcript: string): Promise<string[]> {
	const messages = path.resolve(transcript, '..', '..', 'messages');
	let ids: string[];
	try {
		ids = await readdir(path.join(messages, 'undelivered'));
	} catch {
		return [];
	}

	const bodies = await Promise.all(
		ids.map(async id => {
			const message = await readJsonFile(path.join(messages, `${id}.json`));
			return isRecord(message) ? text(message['content']) : '';
		}),
	);
	return bodies.filter(Boolean);
}

export async function readConversation(
	home: CliHome,
	transcript: string,
): Promise<Conversation> {
	switch (home.cli) {
		case 'claude': {
			const reader = new ClaudeTranscriptReader();
			await readTranscript(transcript, reader);
			return reader.finish();
		}

		case 'codex': {
			const reader = new CodexTranscriptReader();
			await readCodex(home, transcript, reader);
			return reader.finish();
		}

		case 'agy': {
			const reader = new AgyTranscriptReader();
			await readTranscript(transcript, reader);
			const conversation = reader.finish();
			return {
				...conversation,
				undelivered: [
					...conversation.undelivered,
					...(await agyUndelivered(transcript)),
				],
			};
		}
	}
}

/**
 * The events of one stint. A copied or resumed conversation starts with those
 * of an earlier one, which that stint's own part has.
 */
export function eventsWithin(
	conversation: Conversation,
	{begun, ended}: Pick<Stint, 'begun' | 'ended'>,
	/** The last stint is not cut: a CLI may write its last lines as it ends. */
	last: boolean,
): Conversation {
	let at: string | null = null;
	const events = conversation.events.filter(event => {
		at = event.at ?? at;
		if (at === null) return begun === null;
		const time = Date.parse(at);
		return (
			(begun === null || time >= Date.parse(begun)) &&
			(last || time <= Date.parse(ended))
		);
	});
	return {...conversation, events};
}

/** The skill directories agy's own config adds, as it does for skills shared with Claude. */
async function agySkillDirs(home: string): Promise<string[]> {
	const config = await readJsonFile(
		path.join(home, '.gemini', 'config', 'skills.json'),
	);
	return records(isRecord(config) ? config['entries'] : [])
		.map(entry => text(entry['path']))
		.filter(Boolean)
		.map(dir => path.resolve(home, dir.replace(/^~\//, '')));
}

/** Where each CLI looks for a skill of its own, its repo's first. */
async function skillFiles(
	{cli, dir, home}: CliHome,
	worktree: string,
	name: string,
): Promise<string[]> {
	const at = (...parts: string[]) => path.join(...parts, name, 'SKILL.md');
	const shared = [
		at(worktree, '.agents', 'skills'),
		at(home, '.agents', 'skills'),
	];
	switch (cli) {
		case 'claude': {
			return [at(worktree, '.claude', 'skills'), at(dir, 'skills')];
		}

		case 'codex': {
			return [at(worktree, '.codex', 'skills'), ...shared, at(dir, 'skills')];
		}

		case 'agy': {
			const added = await agySkillDirs(home);
			return [
				...shared,
				at(home, '.gemini', 'config', 'skills'),
				at(dir, 'skills'),
				...added.map(skills => at(skills)),
			];
		}
	}
}

export async function findSkill(
	home: CliHome,
	worktree: string,
	called: string,
): Promise<string | null> {
	const [plugin, name] = called.includes(':')
		? (called.split(':', 2) as [string, string])
		: [null, called];
	if (!/^[\w.-]+$/.test(name)) return null;
	const own =
		plugin === null
			? await firstFile(await skillFiles(home, worktree, name))
			: null;
	return (
		own ??
		scan(
			path.join(
				home.cli === 'agy'
					? path.join(home.home, '.gemini', 'config')
					: home.dir,
				'plugins',
			),
			`**/${plugin === null ? '' : `${plugin}*/**/`}skills/${name}/SKILL.md`,
		)
	);
}

/** The skill the work was started with: the first one called. */
async function launchSkill(
	parts: readonly AgentPart[],
	homes: {from: CliHome; to: CliHome},
	worktree: string,
): Promise<HandoffSkill | null> {
	const called = parts
		.flatMap(part => part.conversation.events)
		.find(event => event.kind === 'skill');
	if (called?.kind !== 'skill') return null;
	const {name, args, file} = called;
	const [own, old] = await Promise.all([
		findSkill(homes.to, worktree, name),
		file !== null && (await pathExists(file))
			? file
			: findSkill(homes.from, worktree, name),
	]);
	return {name, args, own, old};
}

/** Jira's document format as plain text. */
function documentText(node: unknown): string {
	if (typeof node === 'string') return node;
	if (!isRecord(node)) return '';
	const children = Array.isArray(node['content']) ? node['content'] : [];
	const inner = children.map(child => documentText(child)).join('');
	switch (node['type']) {
		case 'text': {
			return text(node['text']);
		}

		case 'hardBreak': {
			return '\n';
		}

		case 'listItem': {
			return `- ${inner}`;
		}

		case 'paragraph':
		case 'heading':
		case 'codeBlock': {
			return `${inner}\n`;
		}

		default: {
			return inner;
		}
	}
}

/** The issue as its tracker's CLI prints it. Exported for its tests. */
export function parseIssue(
	provider: TrackerProviderName,
	printed: unknown,
): Pick<
	NonNullable<HandoffFacts['issue']>,
	'title' | 'description' | 'status'
> | null {
	const issue: unknown = Array.isArray(printed) ? printed[0] : printed;
	if (!isRecord(issue)) return null;
	const fields = isRecord(issue['fields']) ? issue['fields'] : issue;
	const state = fields['status'] ?? fields['state'];
	const section = (title: string, value: unknown) => {
		const body = documentText(value).trim();
		return body === '' ? [] : [title === '' ? body : `${title}:\n${body}`];
	};

	const title = text(fields[provider === 'jira' ? 'summary' : 'title']);
	return title === ''
		? null
		: {
				title,
				status: text(isRecord(state) ? state['name'] : state) || null,
				description: [
					...section('', fields['description']),
					...(provider === 'beads'
						? [
								...section('Design', fields['design']),
								...section(
									'Acceptance criteria',
									fields['acceptance_criteria'],
								),
								...section('Notes', fields['notes']),
							]
						: []),
				].join('\n\n'),
			};
}

export type IssueFound =
	| {kind: 'issue'; issue: NonNullable<ReturnType<typeof parseIssue>>}
	| {kind: 'unreadable'; error: unknown};

/** `mainRoot`: where the tracker's CLI runs, as beads finds its database from there. */
export async function readIssue(
	key: string,
	tracker: TrackerProviderName,
	mainRoot: string,
): Promise<IssueFound> {
	const read = issueRead[tracker](key);
	try {
		const result = await runProcess(read.command, read.args, {
			cwd: mainRoot,
			timeoutMs: read.timeoutMs,
		});
		if (!succeeded(result)) throw new Error(processFailure(result));
		const issue = parseIssue(tracker, JSON.parse(result.stdout));
		if (!issue) throw new Error(`${read.command} did not print one`);
		return {kind: 'issue', issue};
	} catch (error) {
		return {kind: 'unreadable', error};
	}
}

export type GitWork = HandoffFacts['git'] & {
	branch: string | null;
	patch: string;
};

const PATCH_MAX_BYTES = 20 * 1024 * 1024;

async function gitOut(
	cwd: string,
	args: string[],
	env?: NodeJS.ProcessEnv,
): Promise<string> {
	return readProcess('git', ['-c', 'core.quotePath=false', ...args], {
		cwd,
		timeoutMs: 60_000,
		maxOutputBytes: PATCH_MAX_BYTES,
		...(env ? {env: {...process.env, ...env}} : {}),
	});
}

const lines = (output: string) => output.split('\n').filter(Boolean);

/**
 * Runs git on the worktree as it is, new files included, in an index of its
 * own, so what the agent had staged stays as it is.
 */
async function gitOnFiles(worktree: string, args: string[]): Promise<string> {
	const scratch = await mkdtemp(path.join(tmpdir(), 'pappardelle-handoff-'));
	const index = {GIT_INDEX_FILE: path.join(scratch, 'index')};
	try {
		await gitOut(worktree, ['read-tree', 'HEAD'], index);
		await gitOut(worktree, ['add', '--all'], index);
		return await gitOut(worktree, args, index);
	} finally {
		await rm(scratch, {recursive: true, force: true});
	}
}

/** What the worktree has over `commit`, committed or not, as a patch. */
const patchSince = async (worktree: string, commit: string): Promise<string> =>
	gitOnFiles(worktree, ['diff', '--cached', '--binary', commit]);

async function headOf(worktree: string): Promise<string> {
	const head = await gitOut(worktree, ['rev-parse', 'HEAD']);
	return head.trim();
}

/** The commit and the files the worktree is at, in one word each. */
export async function worktreeMark(worktree: string): Promise<string> {
	return `${await headOf(worktree)} ${await gitOnFiles(worktree, ['write-tree'])}`;
}

// The commit a patch is against, which git and patch skip as they apply it.
const PATCH_BASE = /^Against commit (\w+)\n/;

export async function uncommittedPatch(worktree: string): Promise<string> {
	const head = await headOf(worktree);
	const patch = await patchSince(worktree, head);
	return patch && `Against commit ${head}\n${patch}`;
}

const IGNORED_FILES_MAX = 20;

/**
 * Documents git ignores that changed since the worktree was made, newest
 * first. An agent's plan is often one, and its transcript names it only when
 * the agent wrote it with its own file tool.
 */
export async function ignoredDocuments(worktree: string): Promise<string[]> {
	const {mtimeMs: made} = await stat(path.join(worktree, '.git'));
	const listed = await gitOut(
		worktree,
		'ls-files --others --ignored --exclude-standard -z -- *.md :(exclude,glob)**/node_modules/**'.split(
			' ',
		),
	);
	const changed: Array<{file: string; at: number}> = [];
	for (const name of listed.split('\0').filter(Boolean)) {
		const file = path.join(worktree, name);
		const found = await lstat(file);
		if (found.isFile() && found.mtimeMs > made)
			changed.push({file, at: found.mtimeMs});
	}

	return changed
		.toSorted((a, b) => b.at - a.at)
		.slice(0, IGNORED_FILES_MAX)
		.map(({file}) => file);
}

export const worktreeChanges = async (worktree: string): Promise<string[]> =>
	lines(await gitOut(worktree, ['status', '--short', '--untracked-files=all']));

async function gitWork(
	worktree: string,
	base: string | null,
	parts: readonly AgentPart[],
	gap: (what: string, error: unknown) => void,
): Promise<GitWork> {
	const or = async <T>(what: string, read: Promise<T>, none: T) => {
		try {
			return await read;
		} catch (error) {
			gap(what, error);
			return none;
		}
	};

	const [branch, commits, changes, patch, documents] = await Promise.all([
		or('the branch', gitOut(worktree, ['branch', '--show-current']), ''),
		base === null
			? ''
			: or(
					'the commits',
					gitOut(worktree, ['log', '--format=%h %s', `${base}..HEAD`]),
					'',
				),
		or('the uncommitted changes', worktreeChanges(worktree), []),
		or('the patch of the uncommitted changes', uncommittedPatch(worktree), ''),
		or('the ignored documents', ignoredDocuments(worktree), []),
	]);
	const written = new Set(
		parts.flatMap(part =>
			part.conversation.events.flatMap(event =>
				event.kind === 'wrote' ? [path.resolve(worktree, event.path)] : [],
			),
		),
	);
	const outside: string[] = [];
	const inside: string[] = [];
	for (const file of written) {
		if (!(await pathExists(file))) continue;
		if (file.startsWith(worktree + path.sep)) inside.push(file);
		else outside.push(file);
	}

	const ignored =
		inside.length === 0
			? []
			: await runProcess('git', ['check-ignore', '--', ...inside], {
					cwd: worktree,
					timeoutMs: 60_000,
				}).then(result => (succeeded(result) ? lines(result.stdout) : []));
	return {
		branch: branch.trim() || null,
		base,
		commits: lines(commits).map(line => {
			const [sha = '', ...subject] = line.split(' ');
			return {sha, subject: subject.join(' ')};
		}),
		changes,
		unlisted: [...new Set([...ignored, ...documents, ...outside])],
		patch,
	};
}

/** What the caller knows from Pappardelle's own stores. */
export type SpaceFacts = Pick<
	HandoffFacts,
	| 'key'
	| 'worktree'
	| 'from'
	| 'to'
	| 'covers'
	| 'role'
	| 'supervisor'
	| 'children'
	| 'stopped'
	| 'draft'
> & {
	prs: HandoffFacts['prs'];
	pending: Pick<HandoffFacts['pending'], 'jobs' | 'dropped' | 'relays'> & {
		/** Messages read outside a transcript, such as Codex's queue. */
		messages: string[];
	};
	issueUrl: string | null;
	base: string | null;
};

export type HandoffSources = {
	stints: readonly Stint[];
	/** Take only what happened after this. */
	since: string | null;
	/** Where the profile of a stint keeps its conversations. */
	homeOf: (agentProfile: string, cli: HandoffCli) => CliHome;
	issue: IssueFound;
};

export type GatheredHandoff = {
	facts: HandoffFacts;
	patch: string;
	skill: string | null;
};

export async function gatherHandoff(
	space: SpaceFacts,
	sources: HandoffSources,
): Promise<GatheredHandoff> {
	const {worktree, key, from, to} = space;
	const gaps: string[] = [];
	const gap = (what: string, error: unknown) => {
		gaps.push(
			`${what} (${error instanceof Error ? error.message.split('\n', 1)[0] : String(error)})`,
		);
	};

	const stints = sources.stints.filter(
		stint => sources.since === null || stint.ended > sources.since,
	);
	const parts: AgentPart[] = [];
	for (const stint of stints) {
		const {agentProfile, cli, sessionId} = stint.from;
		const home = sources.homeOf(agentProfile, cli);
		const transcript =
			sessionId === null ? null : await transcriptOf(home, sessionId);
		if (transcript === null) {
			gaps.push(
				sessionId === null
					? `the conversation of ${agentProfile}, whose hook recorded no session`
					: `the conversation of ${agentProfile} (session ${sessionId}), which is not on disk`,
			);
			continue;
		}

		try {
			parts.push({
				agentProfile,
				cli,
				transcript,
				conversation: eventsWithin(
					await readConversation(home, transcript),
					stint,
					stint === stints.at(-1),
				),
			});
		} catch (error) {
			gap(`the conversation of ${agentProfile}, ${transcript}`, error);
		}
	}

	const {issue} = sources;
	if (issue.kind === 'unreadable') gap('the issue', issue.error);
	const [git, skill] = await Promise.all([
		gitWork(worktree, space.base, parts, gap),
		launchSkill(
			parts,
			{
				from: sources.homeOf(from.agentProfile, from.cli),
				to: sources.homeOf(to.agentProfile, to.cli),
			},
			worktree,
		),
	]);
	const last = parts.at(-1)?.conversation;
	const events = parts.flatMap(part => part.conversation.events);
	const linked = events.flatMap(event =>
		event.kind === 'linked-pr' ? [event.url] : [],
	);
	const {patch, branch, ...work} = git;
	const facts: HandoffFacts = {
		key,
		worktree,
		branch,
		from,
		to,
		covers: space.covers,
		issue:
			issue.kind === 'issue' ? {...issue.issue, url: space.issueUrl} : null,
		role: space.role,
		supervisor: space.supervisor,
		children: space.children,
		parts,
		stopped: space.stopped,
		draft: space.draft,
		skill,
		git: work,
		prs: [
			...space.prs,
			...[...new Set(linked)]
				.filter(url => space.prs.every(pr => pr.url !== url))
				.map(url => ({url, pipeline: null})),
		],
		pending: {
			...space.pending,
			messages: [...(last?.undelivered ?? []), ...space.pending.messages],
			timers: last?.timers ?? [],
			runs: events.flatMap(event =>
				event.kind === 'ran' &&
				(event.outcome === 'background' || event.outcome === 'unfinished') &&
				/\bbrigade\s+run\b/.test(event.command)
					? [event.command]
					: [],
			),
		},
		// A copy of the conversation has the earlier ones.
		note:
			(space.covers === 'pending'
				? stints.slice(-1)
				: // An agent that comes back never saw the one its own switch had.
					sources.stints.filter(
						({ended}) => sources.since === null || ended >= sources.since,
					)
			)
				.flatMap(stint => stint.note ?? [])
				.join('\n\n') || null,
		gaps,
	};
	const skillFile = skill?.own ?? skill?.old;
	return {
		facts,
		patch,
		skill: skillFile ? await Bun.file(skillFile).text() : null,
	};
}

const PART_FILES = {
	handoff: 'handoff.md',
	conversation: 'conversation.md',
	patch: 'uncommitted.patch',
	skill: 'skill.md',
} as const satisfies Record<HandoffPart, string>;

/** Writes a handoff to its directory, which only this user can read. */
export async function saveHandoff(
	dir: string,
	{facts, patch, skill}: GatheredHandoff,
): Promise<void> {
	await mkdir(dir, {recursive: true, mode: 0o700});
	const contents: Record<HandoffPart, string> = {
		handoff: renderHandoff(facts),
		conversation: renderConversation(facts.parts),
		patch,
		skill: skill ?? '',
	};
	await Promise.all(
		HANDOFF_PARTS.map(async part =>
			writeFile(path.join(dir, PART_FILES[part]), contents[part], {
				mode: 0o600,
			}),
		),
	);
}

/** A part's pages, or null when the handoff has no such part. */
export async function handoffPages(
	dir: string,
	part: HandoffPart,
): Promise<string[] | null> {
	try {
		const contents = await Bun.file(path.join(dir, PART_FILES[part])).text();
		return contents === '' ? null : pagesOf(contents);
	} catch {
		return null;
	}
}

const KEPT_HANDOFFS = 3;

/** Deletes a space's handoffs but the newest, the one just written among them. */
export async function pruneHandoffs(
	spaceDir: string,
	/** Switch ids, oldest first. */
	ids: readonly string[],
): Promise<void> {
	const kept = new Set(ids.slice(-KEPT_HANDOFFS));
	let present: string[];
	try {
		present = await readdir(spaceDir);
	} catch {
		return;
	}

	await Promise.all(
		present
			.filter(id => !kept.has(id))
			.map(async id =>
				rm(path.join(spaceDir, id), {recursive: true, force: true}),
			),
	);
}

// A path in a patch header: `diff --git a/x b/x`, quoted when it has odd bytes.
const PATCH_FILE = /^diff --git "?a\/.+? "?b\/(.+?)"?$/m;

/** Each file of a patch with its part of it. */
function patchSections(patch: string): Map<string, string> {
	return new Map(
		patch.split(/^(?=diff --git )/m).flatMap(section => {
			const file = PATCH_FILE.exec(section)?.[1];
			return file === undefined ? [] : [[file, section] as const];
		}),
	);
}

/**
 * What became of the files the handoff's patch changed, in the worktree or its
 * commits. `lost`: no change of them is left. `changed`: they have others now.
 */
export async function patchedFiles(
	dir: string,
	worktree: string,
): Promise<{lost: string[]; changed: string[]}> {
	const patch = await Bun.file(path.join(dir, PART_FILES.patch))
		.text()
		.catch(() => '');
	const against = PATCH_BASE.exec(patch)?.[1];
	if (against === undefined) return {lost: [], changed: []};
	const had = [...patchSections(patch)];
	const now = patchSections(await patchSince(worktree, against));
	return {
		lost: had.flatMap(([file]) => (now.has(file) ? [] : [file])),
		changed: had.flatMap(([file, section]) =>
			now.has(file) && now.get(file) !== section ? [file] : [],
		),
	};
}
