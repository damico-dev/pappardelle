import {SHORT_RESET_WIDTH, shortReset} from './brigade/format.ts';
import type {OfferedAgent} from './brigade/offered.ts';
import type {Room} from './brigade/room.ts';
import {parseRosterName, rosterName} from './brigade/roster-name.ts';
import {rankByFuzzyMatch} from './profile-picker.ts';
import type {ResolvedAgentProfile} from './resolved-agent-profile.ts';
import {POPUP_WIDTH_METHOD} from './text-measure.ts';
import {truncateToWidth} from './truncate-to-width.ts';

export type AgentProfileChoice = {
	name: string;
	source: string;
	/** Set for an agent of brigade's roster, whose effort is chosen beside it. */
	roster?: {efforts: string[]};
};

/** The effort picked for each agent of the roster; none is the agent's default. */
export type PickedEfforts = Readonly<Record<string, string>>;

/** What the popup shows, resolved by the TUI, which holds the current override. */
export type AgentProfileRequest = {
	options: AgentProfileChoice[];
	/** Preselected row: the current pick, else the no-pick row. */
	selected: string;
	/** The profile's own agent profile, marked "(default)" in the list. */
	profileDefault: string;
	/** The room of each agent of the roster, once brigade has answered. */
	rooms?: Promise<ReadonlyMap<string, string>>;
};

/** The agents of brigade's roster as rows, above the config's own profiles. */
export const rosterChoices = (
	agents: ReadonlyArray<
		Pick<OfferedAgent, 'name' | 'agentClass' | 'bestFor'> & {
			efforts: string[];
		}
	>,
): AgentProfileChoice[] =>
	agents.map(({name, agentClass, bestFor, efforts}) => ({
		name,
		source: [agentClass, bestFor].filter(Boolean).join(' · '),
		roster: {efforts},
	}));

const ROOM_UNKNOWN = 'room unknown';

/** How wide the rooms are drawn, also before they are known, so what follows them stays put. */
const ROOM_WIDTH = Math.max(
	ROOM_UNKNOWN.length,
	'back '.length + SHORT_RESET_WIDTH,
);

function roomLabel(room: Room, now: number): string {
	switch (room.kind) {
		case 'free':
		case 'low': {
			return room.kind;
		}

		case 'limited': {
			return room.until === null
				? 'limited'
				: `back ${shortReset(room.until, now)}`;
		}

		case 'unknown': {
			return ROOM_UNKNOWN;
		}
	}
}

export const roomLabels = (
	agents: readonly OfferedAgent[],
	now: number,
): ReadonlyMap<string, string> =>
	new Map(agents.map(({name, room}) => [name, roomLabel(room, now)]));

/** The dim text beside a row's name, with the agent's room once it is known. */
export function choiceDetail(
	{name, source, roster}: AgentProfileChoice,
	rooms: ReadonlyMap<string, string> | null,
): string {
	if (!roster) return source;
	const room = rooms ? (rooms.get(name) ?? ROOM_UNKNOWN) : '…';
	return source ? `${room.padEnd(ROOM_WIDTH)} · ${source}` : room;
}

/** The agent profile a row stands for, with the effort picked for it. */
export const chosenName = (
	{name, roster}: AgentProfileChoice,
	efforts: PickedEfforts,
): string =>
	roster ? rosterName({agent: name, effort: efforts[name] ?? null}) : name;

/** The efforts the list opens with: the profile's own agent at its, and the current pick at its. */
export function openingEfforts({
	options,
	selected,
	profileDefault,
}: AgentProfileRequest): PickedEfforts {
	const efforts = new Map(
		[profileDefault, selected].flatMap(name => {
			const parsed = parseRosterName(name);
			return parsed &&
				options.some(option => option.roster && option.name === parsed.agent)
				? [[parsed.agent, parsed.effort] as const]
				: [];
		}),
	);
	return Object.fromEntries(
		[...efforts].flatMap(([agent, effort]) =>
			effort === null ? [] : [[agent, effort]],
		),
	);
}

/** The efforts after ←/→ on a row, which stop at the agent's default and at its last. */
export function withEffortStep(
	efforts: PickedEfforts,
	{name, roster}: AgentProfileChoice,
	step: -1 | 1,
): PickedEfforts {
	if (!roster) return efforts;
	const at = roster.efforts.indexOf(efforts[name] ?? '') + step;
	const {[name]: _previous, ...rest} = efforts;
	const effort = roster.efforts[Math.min(at, roster.efforts.length - 1)];
	return effort === undefined ? rest : {...rest, [name]: effort};
}

export const AGENT_POPUP_MAX_VISIBLE = 16;

/** The row named '' stands for "no pick": the space launches on its own. */
export const PROFILE_AGENT_LABEL = "profile's agent";

/**
 * What `a` shows on a row of the profile list: the no-pick row, then every
 * agent profile. `profileDefault` is '' on the deferred row, whose profile
 * isn't known until idow fetches the issue.
 */
export function agentProfileRequest(
	agentProfiles: AgentProfileChoice[],
	profileDefault: string,
	picked: string | undefined,
	rooms?: Promise<ReadonlyMap<string, string>>,
): AgentProfileRequest {
	return {
		...(rooms && {rooms}),
		options: [
			{
				name: '',
				source:
					profileDefault === ''
						? "whichever the issue's profile uses"
						: "no pick, the space's own",
			},
			...agentProfiles,
		],
		selected: picked ?? '',
		profileDefault,
	};
}

/**
 * The picks after `name` was chosen on the row `key`. A name is kept even
 * when it is the profile's own agent profile: the space may launch on another
 * by itself (the one it last ran, a station chef's), and a pick is what moves it.
 */
export function withAgentProfilePick(
	picks: Record<string, string>,
	key: string,
	name: string,
): Record<string, string> {
	const {[key]: _previous, ...rest} = picks;
	return name === '' ? rest : {...rest, [key]: name};
}

/**
 * What a pick launches. The profile's own agent goes by its name in the config,
 * which has the env and args of its launch.
 */
export const pickedAgentProfile = (
	picked: string,
	own: Pick<ResolvedAgentProfile, 'name' | 'roster'> | undefined,
): string =>
	picked === own?.name ? (own.roster?.from?.profile.name ?? picked) : picked;

/**
 * Rows of the picker besides the options: border, title and its margin, hint
 * and its margin.
 */
export const AGENT_PICKER_CHROME_ROWS = 6;

/** Border and paddingX={1} on both sides. */
const HORIZONTAL_CHROME = 4;

/** The picker's hint, which sets its minimum width. */
const AGENT_PICKER_HINT = '↑/↓ select · / filter · Enter choose · Esc cancel';
const EFFORT_HINT = '←/→ effort · ';

export const hasEfforts = (options: readonly AgentProfileChoice[]): boolean =>
	options.some(({roster}) => roster);

/** Names longer than this are cut so the source column keeps its room. */
export const AGENT_PICKER_NAME_MAX_WIDTH = 32;

export function cutAgentProfileName(name: string): string {
	return truncateToWidth(name, AGENT_PICKER_NAME_MAX_WIDTH, POPUP_WIDTH_METHOD);
}

/** Room for the "↑/↓ N more" rows once the list scrolls. */
const SCROLL_MARKER_ROWS = 2;

/** Rows the picker needs to show `optionCount` options without scrolling. */
export function agentPickerHeight(optionCount: number): number {
	return (
		AGENT_PICKER_CHROME_ROWS +
		Math.min(optionCount, AGENT_POPUP_MAX_VISIBLE) +
		(optionCount > AGENT_POPUP_MAX_VISIBLE ? SCROLL_MARKER_ROWS : 0)
	);
}

/** Columns the picker wants: 60% of the client, but never narrower than its hint. */
export function agentPickerWidth(
	clientCols: number,
	options: readonly AgentProfileChoice[],
): number {
	return Math.max(
		Math.floor(clientCols * 0.6),
		AGENT_PICKER_HINT.length +
			(hasEfforts(options) ? EFFORT_HINT.length : 0) +
			HORIZONTAL_CHROME,
	);
}

/**
 * How many options fit in a picker `height` rows tall, and whether the
 * "↑/↓ N more" rows fit beside them. tmux shrinks a popup that doesn't fit the
 * client, and output taller than the popup scrolls its first rows out of
 * view. A popup too short for both drops the markers to keep one option.
 */
export function agentPopupList(
	optionCount: number,
	height: number,
): {rows: number; scrollMarkers: boolean} {
	const room = height - AGENT_PICKER_CHROME_ROWS;
	if (optionCount <= Math.min(AGENT_POPUP_MAX_VISIBLE, room))
		return {rows: optionCount, scrollMarkers: false};
	const rows = Math.min(AGENT_POPUP_MAX_VISIBLE, room - SCROLL_MARKER_ROWS);
	return rows >= 1
		? {rows, scrollMarkers: true}
		: {rows: 1, scrollMarkers: false};
}

export function agentProfileLabel(name: string): string {
	return name || PROFILE_AGENT_LABEL;
}

/**
 * Narrow the list to the agent profiles whose name (or the profile's-agent
 * label) matches the query; see rankByFuzzyMatch.
 */
export function filterAgentProfiles(
	options: AgentProfileChoice[],
	query: string,
): AgentProfileChoice[] {
	return rankByFuzzyMatch(options, query, option => [
		agentProfileLabel(option.name),
	]);
}
