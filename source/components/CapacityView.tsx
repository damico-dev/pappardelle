import {homedir} from 'node:os';
import {useKeyboard} from '@opentui/react';
import {useCallback, useEffect, useState} from 'react';
import {capacityViewLines} from '../brigade/capacity-view.ts';
import type {Capacity} from '../brigade/capacity-feed.ts';
import {SOUS_CHEF_NAME, sousChefLaunch} from '../config.ts';
import {typedText} from '../key-press.ts';
import {MAIN_WORKTREE_KEY} from '../space-utils.ts';
import {useTuiServices} from '../tui-services.tsx';
import {dimText, terminalColor, textAttributes} from '../tui-style.ts';
import {capacityRuns} from './capacity-runs.ts';
import {handleTextViewerKey} from './text-viewer-keys.ts';
import TruncatedLine from './TruncatedLine.tsx';
import {useCapacity} from './use-capacity.ts';

type Props = {width: number; height: number; onClose: () => void};

// Border (2), the title row and the hint row.
const CHROME_ROWS = 4;
// Border (2) plus paddingX={1} on each side.
const CHROME_COLUMNS = 4;

/** Everything brigade says of its accounts, and its runs. */
export default function CapacityView({width, height, onClose}: Props) {
	const {capacity: feed, config} = useTuiServices();
	const [top, setTop] = useState(0);
	const inner = Math.max(1, width - CHROME_COLUMNS);
	const viewHeight = Math.max(1, height - CHROME_ROWS);
	const lines = useCapacity(
		useCallback(
			(capacity: Capacity, now: number) =>
				capacity.kind === 'off'
					? null
					: capacityViewLines(capacity, {
							width: inner,
							now,
							spaceName: key =>
								key === MAIN_WORKTREE_KEY &&
								sousChefLaunch(config.current().config)
									? SOUS_CHEF_NAME
									: key,
							home: homedir(),
						}),
			[inner, config],
		),
	);
	const isRefreshing = useCapacity(isBeingRefreshed);
	const isOff = lines === null;

	useEffect(() => feed.followRuns(), [feed]);
	// Brigade was turned off in the config.
	useEffect(() => {
		if (isOff) onClose();
	}, [isOff, onClose]);

	const lineCount = lines?.length ?? 0;
	// Runs that end shorten it under a view that was at its end.
	const shownTop = Math.min(top, Math.max(0, lineCount - viewHeight));
	useKeyboard(event => {
		const input = typedText(event);
		if (input === 'r') {
			void feed.refresh();
			return;
		}

		const result =
			input === 'b'
				? ({action: 'close'} as const)
				: handleTextViewerKey(event, {top: shownTop, lineCount, viewHeight});
		if (result.action === 'close') onClose();
		else setTop(result.top);
	});

	return (
		<box
			border
			flexDirection="column"
			borderStyle="rounded"
			borderColor={terminalColor('cyan')}
			flexGrow={1}
			paddingX={1}
		>
			<text
				flexShrink={1}
				attributes={textAttributes({bold: true})}
				fg={terminalColor('cyan')}
				wrapMode="none"
				height={1}
			>
				Brigade
			</text>
			<box flexDirection="column" height={viewHeight} overflow="hidden">
				{lines?.slice(shownTop, shownTop + viewHeight).map((line, index) => (
					<TruncatedLine key={shownTop + index} runs={capacityRuns(line)} />
				))}
			</box>
			<text {...dimText()} wrapMode="none" height={1}>
				{isRefreshing ? (
					'refreshing…'
				) : (
					<>
						<span fg={terminalColor('cyan')}>r</span> refresh
					</>
				)}{' '}
				· <span fg={terminalColor('cyan')}>j/k</span> scroll ·{' '}
				<span fg={terminalColor('yellow')}>Esc</span> close
			</text>
		</box>
	);
}

const isBeingRefreshed = (capacity: Capacity): boolean =>
	capacity.kind === 'on' && capacity.refreshing;
