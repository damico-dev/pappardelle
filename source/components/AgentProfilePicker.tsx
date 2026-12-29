import {useKeyboard, usePaste} from '@opentui/react';
import {textAttributes, terminalColor, dimText} from '../tui-style.ts';
import {useEffect, useState} from 'react';
import {displayWidth, POPUP_WIDTH_METHOD} from '../text-measure.ts';

import {
	computePickerWindow,
	handleFilterablePickerKey,
	pasteIntoFilterablePicker,
	type FilterablePickerState,
} from '../profile-picker.ts';
import {
	cutAgentProfileName,
	agentPopupList,
	agentProfileLabel,
	choiceDetail,
	chosenName,
	filterAgentProfiles,
	hasEfforts,
	openingEfforts,
	withEffortStep,
	type AgentProfileRequest,
} from '../agent-profile-picker.ts';
import {rosterName} from '../brigade/roster-name.ts';
import TruncatedLine from './TruncatedLine.tsx';

type Props = {
	request: AgentProfileRequest;
	availableHeight: number;
	onChoose: (name: string) => void;
	onCancel: () => void;
};

export default function AgentProfilePicker({
	request,
	availableHeight,
	onChoose,
	onCancel,
}: Props) {
	const [efforts, setEfforts] = useState(() => openingEfforts(request));
	const [state, setState] = useState<FilterablePickerState>(() => ({
		query: null,
		index: Math.max(
			0,
			request.options.findIndex(
				option => chosenName(option, efforts) === request.selected,
			),
		),
	}));
	const [rooms, setRooms] = useState<ReadonlyMap<string, string> | null>(null);
	useEffect(() => {
		void request.rooms?.then(setRooms);
	}, [request.rooms]);
	const options = filterAgentProfiles(request.options, state.query ?? '');

	usePaste(event => {
		setState(
			pasteIntoFilterablePicker(state, new TextDecoder().decode(event.bytes)),
		);
	});

	useKeyboard(event => {
		const shown = filterAgentProfiles(request.options, state.query ?? '');
		if (event.name === 'left' || event.name === 'right') {
			const option = shown[state.index];
			if (option)
				setEfforts(
					withEffortStep(efforts, option, event.name === 'left' ? -1 : 1),
				);
			return;
		}

		const result = handleFilterablePickerKey(state, event, shown.length);
		setState(result.state);
		if (result.action === 'submit' || result.action === 'select') {
			const chosen = shown[result.state.index];
			if (chosen) onChoose(chosenName(chosen, efforts));
			else onCancel();
		} else if (result.action === 'back') {
			onCancel();
		}
	});

	const list = agentPopupList(request.options.length, availableHeight);
	const {start, end, above, below} = computePickerWindow(
		options.length,
		state.index,
		list.rows,
	);
	// The default marker sits with the name so a truncated source can't hide it.
	const label = (name: string) =>
		cutAgentProfileName(agentProfileLabel(name)) +
		(name === request.profileDefault ? ' (default)' : '');
	// Sized from the whole list and every effort, so the columns don't shift as
	// the filter narrows or an effort changes.
	const nameWidth = Math.max(
		...request.options
			.flatMap(({name, roster}) => [
				name,
				...(roster?.efforts.map(effort => rosterName({agent: name, effort})) ??
					[]),
			])
			.map(name => displayWidth(label(name), POPUP_WIDTH_METHOD)),
	);

	return (
		<box
			border
			flexDirection="column"
			borderStyle="rounded"
			borderColor={terminalColor('cyan')}
			flexGrow={1}
			paddingX={1}
		>
			<box flexDirection="row" marginBottom={1}>
				<text
					flexShrink={1}
					attributes={textAttributes({bold: true})}
					fg={terminalColor('cyan')}
				>
					Agent profile
				</text>
			</box>
			{list.scrollMarkers && above > 0 && (
				<text {...dimText()}>↑ {above} more</text>
			)}
			{options.length === 0 && <text {...dimText()}>No match</text>}
			{options.slice(start, end).map((option, offset) => {
				const isSelected = start + offset === state.index;
				return (
					<TruncatedLine
						key={option.name}
						runs={[
							{
								text: `${isSelected ? '❯ ' : '  '}${padToWidth(label(chosenName(option, efforts)), nameWidth)} `,
								attributes: textAttributes({bold: isSelected}),
								fg: terminalColor(isSelected ? 'green' : undefined),
							},
							{text: choiceDetail(option, rooms), ...dimText()},
						]}
					/>
				);
			})}
			{list.scrollMarkers && below > 0 && (
				<text {...dimText()}>↓ {below} more</text>
			)}
			<box flexDirection="row" marginTop={1}>
				{state.query === null ? (
					<text {...dimText()} wrapMode="none" height={1}>
						<span fg={terminalColor('green')}>↑/↓</span> select ·{' '}
						{hasEfforts(request.options) && (
							<>
								<span fg={terminalColor('green')}>←/→</span> effort ·{' '}
							</>
						)}
						<span fg={terminalColor('cyan')}>/</span> filter ·{' '}
						<span fg={terminalColor('green')}>Enter</span> choose ·{' '}
						<span fg={terminalColor('yellow')}>Esc</span> cancel
					</text>
				) : (
					<text fg={terminalColor()} flexShrink={1} wrapMode="none" height={1}>
						<span fg={terminalColor('cyan')}>/{state.query}</span>
						<span attributes={textAttributes({inverse: true})}> </span>
						<span attributes={textAttributes({dim: true})}>
							{' '}
							· <span fg={terminalColor('green')}>Enter</span> choose ·{' '}
							<span fg={terminalColor('yellow')}>Esc</span> clear
						</span>
					</text>
				)}
			</box>
		</box>
	);
}

function padToWidth(text: string, width: number): string {
	return (
		text +
		' '.repeat(Math.max(0, width - displayWidth(text, POPUP_WIDTH_METHOD)))
	);
}
