// The document a new agent starts from when a space changes agents. Built from
// facts already on disk, with no model call, so it can always be made: a
// source that could not be read is named in it instead of left out.

import type {
	Conversation,
	ProgressStep,
	SessionTimer,
	TimedEvent,
} from './conversation.ts';
import type {SpaceRole} from './space-role.ts';

export const HANDOFF_CLIS = ['claude', 'codex', 'agy'] as const;

export type HandoffCli = (typeof HANDOFF_CLIS)[number];

/** What a handoff is read in: the document itself, and what it points to. */
export const HANDOFF_PARTS = [
	'handoff',
	'conversation',
	'patch',
	'skill',
] as const;
export type HandoffPart = (typeof HANDOFF_PARTS)[number];

/** One agent's part of the space's work, oldest first in `HandoffFacts.parts`. */
export type AgentPart = {
	agentProfile: string;
	cli: HandoffCli;
	/** Where its own transcript is, for what the handoff leaves out. */
	transcript: string;
	conversation: Conversation;
};

/** What the old agent was doing when it was ended. */
export type StoppedAt =
	| {kind: 'idle'}
	| {kind: 'usage-limit'; resetsAt: Date | null}
	/** An API error ended its turn. */
	| {kind: 'failed'; error: string}
	| {
			kind: 'question';
			questions: Array<{question: string; options: string[]}>;
	  }
	| {kind: 'permission'; request: string}
	| {kind: 'interrupted'}
	| {kind: 'not-running'};

/** The launch skill as the new agent can use it. */
export type HandoffSkill = {
	name: string;
	args: string;
	/** Its SKILL.md where the new agent finds it. */
	own: string | null;
	/** The old agent's SKILL.md. */
	old: string | null;
};

export type HandoffFacts = {
	key: string;
	worktree: string;
	branch: string | null;
	from: {agentProfile: string; cli: HandoffCli};
	to: {agentProfile: string; cli: HandoffCli; skillPrefix: string};
	/**
	 * `full`: the new agent knows nothing of the work. `since`: it had a
	 * conversation here and `parts` hold what happened after it. `pending`: it
	 * goes on with a copy of the conversation, so only what a transcript can't
	 * hold is new to it.
	 */
	covers: 'full' | 'since' | 'pending';
	issue: {
		title: string;
		description: string;
		url: string | null;
		status: string | null;
	} | null;
	role: SpaceRole;
	/** Who answers and relays the space's prompts, or null when only the chef does. */
	supervisor: string | null;
	children: Array<{key: string; title: string | null; state: string}>;
	parts: AgentPart[];
	stopped: StoppedAt;
	/** Text in the input box that was never sent. */
	draft: string | null;
	skill: HandoffSkill | null;
	git: {
		base: string | null;
		commits: Array<{sha: string; subject: string}>;
		/** `git status --short` lines. */
		changes: string[];
		/** Files of the work that git doesn't list: ignored ones, and ones outside the worktree. */
		unlisted: string[];
	};
	prs: Array<{url: string; pipeline: string | null}>;
	pending: {
		messages: string[];
		jobs: Array<{id: string; what: string}>;
		/** The old agent's `after_limit` messages, dropped by the switch. */
		dropped: string[];
		timers: SessionTimer[];
		relays: string[];
		runs: string[];
	};
	/** What whoever asked for the switch had to add. */
	note: string | null;
	/** What could not be read, in words. */
	gaps: string[];
};

// Each CLI cuts a tool's output that is too long, Codex at about 10k tokens.
export const PAGE_CHARS = 18_000;
// What the chef and the supervisor said has no other copy the new agent would
// find by itself, so it gets most of the room.
const TOLD_CHARS = 28_000;
const TOLD_MESSAGE_CHARS = 5000;
const REPLIES = 6;
const REPLY_CHARS = 2500;
const SUMMARY_CHARS = 9000;
const COMMANDS = 15;
const COMMAND_CHARS = 600;
const OUTPUT_CHARS = 1200;
const LISTED = 60;

function cut(text: string, max: number): string {
	return text.length <= max
		? text
		: `${text.slice(0, max)}\n[… ${text.length - max} more characters in the conversation]`;
}

function cutStart(text: string, max: number): string {
	return text.length <= max ? text : `[…]\n${text.slice(-max)}`;
}

function quoted(text: string): string {
	return text
		.split('\n')
		.map(line => (line === '' ? '>' : `> ${line}`))
		.join('\n');
}

/** A fence longer than any in `text`, so nothing in it ends the block. */
function fenced(text: string): string {
	const longest = Math.max(
		2,
		...[...text.matchAll(/`+/g)].map(([run]) => run.length),
	);
	const fence = '`'.repeat(longest + 1);
	return `${fence}\n${text}\n${fence}`;
}

function list(items: readonly string[], max = LISTED): string {
	const shown = items.slice(0, max).map(item => `- ${item}`);
	if (items.length > max) shown.push(`- and ${items.length - max} more`);
	return shown.join('\n');
}

function clock(at: string | null): string {
	return at ? `${at.slice(0, 16).replace('T', ' ')} UTC` : 'no time';
}

function speaker(from: string | null): string {
	return from === null ? 'The chef' : `@${from}`;
}

type Block = {title: string; body: string} | null;

function block(title: string, ...parts: Array<string | null>): Block {
	const body = parts.filter(part => part !== null && part !== '').join('\n\n');
	return body === '' ? null : {title, body};
}

function events(facts: HandoffFacts): TimedEvent[] {
	return facts.parts.flatMap(part => part.conversation.events);
}

function toldText(event: TimedEvent, max = Infinity): string | null {
	if (event.kind === 'told')
		return `**${speaker(event.from)}**, ${clock(event.at)}:\n${quoted(cut(event.text, max))}`;
	if (event.kind !== 'asked') return null;
	return [
		`**The old agent asked**, ${clock(event.at)}:`,
		...event.questions.map(
			({question, options, answer}) =>
				`- ${question}${options.length > 0 ? ` (${options.join(' / ')})` : ''}\n  ${answer === null ? 'No answer on record' : `Answer: ${answer}`}`,
		),
	].join('\n');
}

/** An earlier switch's order to read a handoff, which was for the agent of then. */
function isHandoffOrder(event: TimedEvent): boolean {
	return (
		event.kind === 'told' &&
		event.from === 'pappardelle' &&
		event.text.includes('space_handoff_read')
	);
}

/** Everything said to the agent, the newest kept whole when it doesn't all fit. */
function toldBlock(facts: HandoffFacts): Block {
	const said = events(facts)
		.filter(event => !isHandoffOrder(event))
		.map(event => toldText(event, TOLD_MESSAGE_CHARS))
		.filter(text => text !== null);
	const kept: string[] = [];
	let room = TOLD_CHARS;
	// The first message is the task itself, so it is never the one left out.
	const [first, ...rest] = said;
	if (first !== undefined) room -= first.length;
	for (const text of rest.toReversed()) {
		if (text.length > room) break;
		room -= text.length;
		kept.unshift(text);
	}

	const left = rest.length - kept.length;
	return block(
		'What the chef and the other agents said',
		first === undefined
			? null
			: "In their words, oldest first. What was decided here still holds: don't ask it again. An approval covers only what it was given for.",
		first ?? null,
		left > 0
			? `[${left} messages left out here; they are in the \`conversation\` part]`
			: null,
		...kept,
	);
}

function stoppedBlock({stopped, draft}: HandoffFacts): Block {
	const where = (() => {
		switch (stopped.kind) {
			case 'idle': {
				return 'It had ended its turn and was waiting for a message.';
			}

			case 'usage-limit': {
				return `It had reached its account's usage limit${stopped.resetsAt ? `, which resets ${stopped.resetsAt.toISOString()}` : ''}, so its last turn may have been cut short.`;
			}

			case 'failed': {
				return `Its last turn ended in an API error, so it may have been cut short: ${stopped.error}`;
			}

			case 'question': {
				return [
					'It was waiting for an answer to this. Nobody has answered it. Ask it again before you do anything that depends on it, and do not choose the answer yourself:',
					...stopped.questions.map(
						({question, options}) =>
							`- ${question}${options.map(option => `\n  - ${option}`).join('')}`,
					),
				].join('\n');
			}

			case 'permission': {
				return `It was waiting for permission for this. It was not given, and this did not run:\n${fenced(stopped.request)}`;
			}

			case 'interrupted': {
				return 'It was stopped in the middle of its turn. Check what its last command did before you run it again.';
			}

			case 'not-running': {
				return 'It was not running any more.';
			}
		}
	})();
	return block(
		'Where it stopped',
		where,
		draft === null
			? null
			: `This text was in its input box and was never sent. It may be the chef's unfinished message, so don't act on it; ask if it matters:\n${quoted(draft)}`,
	);
}

function skillBlock({skill, to}: HandoffFacts): Block {
	if (!skill) return null;
	const {name, args, own, old} = skill;
	const call = `The work was started with the skill \`${name}\`${args ? ` and the arguments \`${args}\`` : ''}.`;
	const step =
		"Go on from the step it had reached. Don't start the skill from the top.";
	if (own !== null)
		return block(
			'The skill you work by',
			`${call} You have it as \`${to.skillPrefix}${name}\`, at ${own}. Read it in the \`skill\` part of this handoff. ${step}`,
		);
	if (old !== null)
		return block(
			'The skill you work by',
			`${call} You don't have this skill. Its text, written for the old agent, is the \`skill\` part of this handoff: follow it. Where it names a tool or a skill you don't have, do the same with what you have, and say so in your report. ${step}`,
		);
	return block(
		'The skill you work by',
		`${call} You don't have this skill, and its text could not be found. Go by what was said and done below.`,
	);
}

function progressLine({status, title}: ProgressStep): string {
	const mark =
		status === 'completed' ? 'x' : status === 'in_progress' ? '~' : ' ';
	return `- [${mark}] ${title}`;
}

function progressBlock(facts: HandoffFacts): Block {
	const all = events(facts);
	const steps = facts.parts.at(-1)?.conversation.progress ?? [];
	const summary = all.findLast(event => event.kind === 'summary');
	const after = summary ? all.slice(all.indexOf(summary) + 1) : all;
	const replies = after
		.filter(event => event.kind === 'replied')
		.slice(-REPLIES);
	return block(
		'How far the work got',
		steps.length > 0
			? `Its own list of steps ([x] done, [~] under way):\n${steps.map(step => progressLine(step)).join('\n')}`
			: null,
		summary?.kind === 'summary'
			? `The summary it worked from after its last compaction, ${clock(summary.at)}:\n${quoted(cut(summary.text, SUMMARY_CHARS))}`
			: null,
		replies.length > 0
			? `The last things it said, oldest first:\n\n${replies
					.map(
						event =>
							`${clock(event.at)}:\n${quoted(cut(event.kind === 'replied' ? event.text : '', REPLY_CHARS))}`,
					)
					.join('\n\n')}`
			: null,
	);
}

function taskBlock(facts: HandoffFacts): Block {
	const {key, issue, covers} = facts;
	if (issue)
		return block(
			'The task',
			`**${key}: ${issue.title}**${issue.status ? ` (${issue.status})` : ''}${issue.url ? `\n${issue.url}` : ''}`,
			covers === 'full' && issue.description ? quoted(issue.description) : null,
		);
	if (covers !== 'full')
		return block(
			'The task',
			'No issue could be read. The task is still the one you had.',
		);
	const opening = events(facts).find(
		// Pappardelle's own notes, such as an earlier switch's, are no task.
		event => event.kind === 'told' && event.from !== 'pappardelle',
	);
	return block(
		'The task',
		opening?.kind === 'told'
			? `No issue could be read, so the task is what the space was opened with:\n${quoted(opening.text)}`
			: 'No issue could be read, and nothing was said in the space yet. Ask what the task is.',
	);
}

function workBlock({git, prs, branch}: HandoffFacts): Block {
	return block(
		'What is already done',
		"This is in the worktree now. Don't do it again, and don't discard it.",
		git.commits.length > 0
			? `Commits on ${branch ?? 'the branch'}${git.base ? ` since ${git.base}` : ''}, newest first:\n${list(git.commits.map(({sha, subject}) => `${sha} ${subject}`))}`
			: `No commits on ${branch ?? 'the branch'} yet.`,
		git.changes.length > 0
			? `Not committed (\`git status --short\`). The \`patch\` part of this handoff has these changes, new files included, as they were when the old agent stopped:\n${fenced(git.changes.slice(0, LISTED).join('\n') + (git.changes.length > LISTED ? `\n… ${git.changes.length - LISTED} more` : ''))}`
			: 'Nothing is uncommitted.',
		git.unlisted.length > 0
			? `Files of this work that git doesn't show, such as its plan:\n${list(git.unlisted)}`
			: null,
		prs.length > 0
			? `Pull requests already open. Don't open another:\n${list(prs.map(({url, pipeline}) => `${url}${pipeline ? ` (checks: ${pipeline})` : ''}`))}`
			: null,
	);
}

function commandsBlock(facts: HandoffFacts): Block {
	const ran = events(facts)
		.filter(event => event.kind === 'ran')
		.slice(-COMMANDS);
	return block(
		'The last commands it ran',
		ran.length === 0
			? null
			: ran
					.map(event => {
						const how = {
							ok: 'ok',
							failed: 'FAILED',
							unfinished: 'NO RESULT: it was cut off, or still running',
							background:
								'was running in the background, and ended with the agent',
						}[event.outcome];
						const exit =
							event.exitCode === null ? '' : ` (exit ${event.exitCode})`;
						const output =
							event.outcome === 'ok' && event !== ran.at(-1)
								? ''
								: cutStart(event.output, OUTPUT_CHARS);
						return `${how}${exit}, ${clock(event.at)}:\n${fenced(cut(event.command, COMMAND_CHARS))}${output ? `\n${fenced(output)}` : ''}`;
					})
					.join('\n\n'),
	);
}

function pendingBlock({pending}: HandoffFacts): Block {
	const {messages, jobs, dropped, timers, relays, runs} = pending;
	return block(
		'Still pending',
		messages.length > 0
			? `Messages the old agent had not read. They are for you now:\n\n${messages.map(message => quoted(message)).join('\n\n')}`
			: null,
		jobs.length > 0
			? `Pappardelle's scheduled messages to this space, which stay:\n${list(jobs.map(({id, what}) => `${id}: ${what}`))}`
			: null,
		dropped.length > 0
			? `Messages set for when the old agent's usage limit reset. They are dropped now that you do the work:\n${list(dropped)}`
			: null,
		timers.length > 0
			? `Timers the old agent had set in its own session, which ended with it. Set again the ones the work still needs:\n${list(timers.map(({when, prompt}) => `${when}: ${prompt}`))}`
			: null,
		relays.length > 0
			? `Questions of other spaces it had relayed to the chef. Its dialog is gone: read each with space_state and relay it again:\n${list(relays)}`
			: null,
		runs.length > 0
			? `Brigade runs it started in this worktree. They end about 90 seconds after the agent that started them:\n${list(runs)}`
			: null,
	);
}

function roleBlock(facts: HandoffFacts): Block {
	const {role, key, supervisor, children} = facts;
	const you = {
		'sous-chef': 'You are the sous-chef.',
		'station-chef': `You are the station chef of ${key}: you coordinate its child spaces and merge their work into its branch.`,
		child: `${key} is a child space.`,
		worker: `You do the work of ${key} yourself.`,
	}[role];
	return block(
		'Your place',
		supervisor === null
			? `${you} You report to the chef, here in this session.`
			: `${you} Your supervisor is @${supervisor}. Message it when you are blocked or done, with space_message.`,
		children.length > 0
			? `Your child spaces, already open. Don't open them again:\n${list(children.map(child => `@${child.key}${child.title ? `, ${child.title}` : ''}: ${child.state}`))}`
			: null,
	);
}

function sourcesBlock(facts: HandoffFacts): Block {
	return block(
		'Where this comes from',
		'The other parts of this handoff: `conversation` (all that was said and run, with long outputs cut), `patch` (the uncommitted changes)' +
			(facts.skill && (facts.skill.own ?? facts.skill.old)
				? ", `skill` (the skill's text)."
				: '.'),
		facts.parts.length > 0
			? `The transcripts, if you need more:\n${list(facts.parts.map(part => `${part.agentProfile} (${part.cli}): ${part.transcript}`))}`
			: null,
		facts.gaps.length > 0
			? `Could not be read, so it is missing here:\n${list(facts.gaps)}`
			: null,
	);
}

function introduction(facts: HandoffFacts): string {
	const {key, from, to, covers, worktree, branch} = facts;
	const place = `Worktree ${worktree}${branch ? `, branch ${branch}` : ''}.`;
	switch (covers) {
		case 'full': {
			return `You (${to.agentProfile}) take over ${key} from ${from.agentProfile}, whose session has ended. You go on with its work in the same worktree. ${place}`;
		}

		case 'since': {
			return `You (${to.agentProfile}) worked on ${key} before. ${from.agentProfile} went on with it after you, and you now take it back. This is what happened since your last message. ${place}`;
		}

		case 'pending': {
			return `You now run as ${to.agentProfile}, with a copy of the conversation ${from.agentProfile} had. The conversation is complete; this is only what it doesn't show. ${place}`;
		}
	}
}

/** The handoff itself, in Markdown. */
export function renderHandoff(facts: HandoffFacts): string {
	const {key, covers, note} = facts;
	const blocks: Block[] =
		covers === 'pending'
			? [
					stoppedBlock(facts),
					pendingBlock(facts),
					block('Added by whoever asked for the switch', note && quoted(note)),
					facts.gaps.length > 0
						? block('Could not be read', list(facts.gaps))
						: null,
				]
			: [
					taskBlock(facts),
					roleBlock(facts),
					stoppedBlock(facts),
					block('Added by whoever asked for the switch', note && quoted(note)),
					toldBlock(facts),
					skillBlock(facts),
					progressBlock(facts),
					workBlock(facts),
					commandsBlock(facts),
					pendingBlock(facts),
					sourcesBlock(facts),
				];
	return [
		`# Handoff of ${key}`,
		introduction(facts),
		...blocks
			.filter(each => each !== null)
			.map(({title, body}) => `## ${title}\n\n${body}`),
	].join('\n\n');
}

function eventText(event: TimedEvent): string {
	const when = clock(event.at);
	switch (event.kind) {
		case 'told':
		case 'asked': {
			return toldText(event)!;
		}

		case 'replied': {
			return `**The agent**, ${when}:\n${event.text}`;
		}

		case 'summary': {
			return `**Compaction summary**, ${when}:\n${quoted(event.text)}`;
		}

		case 'ran': {
			const output = cutStart(event.output, OUTPUT_CHARS);
			return `**Ran** (${event.outcome}${event.exitCode === null ? '' : `, exit ${event.exitCode}`}), ${when}:\n${fenced(event.command)}${output ? `\n${fenced(output)}` : ''}`;
		}

		case 'wrote': {
			return `**Wrote** ${event.path}, ${when}`;
		}

		case 'skill': {
			return `**Skill** ${event.name}${event.args ? ` ${event.args}` : ''}, ${when}`;
		}

		case 'linked-pr': {
			return `**Pull request** ${event.url}, ${when}`;
		}

		case 'interrupted': {
			return `**Interrupted**, ${when}`;
		}
	}
}

/** Everything that was said and run, in one format for the three CLIs. */
export function renderConversation(parts: readonly AgentPart[]): string {
	return parts
		.flatMap(part => [
			`# ${part.agentProfile} (${part.cli})`,
			...part.conversation.events.map(event => eventText(event)),
		])
		.join('\n\n');
}

/** `text` in pages no longer than `max`, cut between lines where one fits. */
export function pagesOf(text: string, max = PAGE_CHARS): string[] {
	const pages: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const newline = rest.lastIndexOf('\n', max);
		const end = newline > max / 2 ? newline + 1 : max;
		pages.push(rest.slice(0, end));
		rest = rest.slice(end);
	}

	pages.push(rest);
	return pages;
}
