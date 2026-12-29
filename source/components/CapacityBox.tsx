import {memo} from 'react';
import type {CapacityRail} from '../brigade/capacity-rail.ts';
import {capacityRuns} from './capacity-runs.ts';
import PaneFrame, {RailDivider} from './PaneFrame.tsx';
import {ROW_PADDING_CELLS} from './SpaceListItem.tsx';
import TruncatedLine from './TruncatedLine.tsx';

/** What each account of brigade has left, at the bottom of the rail. */
function CapacityBox({
	rail: {rows, age},
	isActive,
	hasNativeBorders,
}: {
	rail: CapacityRail;
	isActive: boolean;
	hasNativeBorders: boolean;
}) {
	const lines = rows.map((row, index) => (
		<box
			key={index}
			height={1}
			flexShrink={0}
			paddingLeft={ROW_PADDING_CELLS}
			paddingRight={ROW_PADDING_CELLS}
		>
			<TruncatedLine runs={capacityRuns(row)} />
		</box>
	));
	return hasNativeBorders ? (
		<box flexDirection="column" flexShrink={0}>
			<RailDivider title="brigade" trailing={age} isActive={isActive} />
			{lines}
		</box>
	) : (
		<PaneFrame title="brigade" trailing={age} isActive={isActive}>
			{lines}
		</PaneFrame>
	);
}

export default memo(CapacityBox);
