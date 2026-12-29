import type {TimedEvent} from '../../source/conversation.ts';
import type {HandoffFacts} from '../../source/handoff.ts';

export const HANDOFF_AT = '2026-01-01T10:00:00.000Z';
/** Something said to the agent, by the chef unless `from` names a space. */
export const told = (text: string, from: string | null = null): TimedEvent => ({
	kind: 'told',
	from,
	text,
	at: HANDOFF_AT,
});

/** The facts of a Claude space handed to Codex, with `events` as its conversation. */
export function handoffFacts(
	events: TimedEvent[],
	patch: Partial<HandoffFacts> = {},
): HandoffFacts {
	return {
		key: 'STA-1',
		worktree: '/w',
		branch: 'STA-1',
		from: {agentProfile: 'opus', cli: 'claude'},
		to: {agentProfile: 'sol', cli: 'codex', skillPrefix: '$'},
		covers: 'full',
		issue: {title: 'Fix it', description: 'All of it', url: null, status: null},
		role: 'worker',
		supervisor: 'main',
		children: [],
		parts: [
			{
				agentProfile: 'opus',
				cli: 'claude',
				transcript: '/t.jsonl',
				conversation: {events, progress: [], timers: [], undelivered: []},
			},
		],
		stopped: {kind: 'idle'},
		draft: null,
		skill: null,
		git: {base: 'main', commits: [], changes: [], unlisted: []},
		prs: [],
		pending: {
			messages: [],
			jobs: [],
			dropped: [],
			timers: [],
			relays: [],
			runs: [],
		},
		note: null,
		gaps: [],
		...patch,
	};
}
