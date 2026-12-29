import type {CapacityText, Tone} from '../brigade/capacity-rail.ts';
import {terminalColor, textAttributes} from '../tui-style.ts';
import type {Run} from './TruncatedLine.tsx';

const STYLES: Record<Tone, {color?: string; dim?: boolean; bold?: boolean}> = {
	plain: {},
	name: {bold: true},
	dim: {dim: true},
	low: {color: 'yellow'},
	limited: {color: 'red'},
};

export const capacityRuns = (texts: readonly CapacityText[]): Run[] =>
	texts.map(({text, tone}) => {
		const {color, dim, bold} = STYLES[tone];
		return {
			text,
			fg: terminalColor(color),
			attributes: textAttributes({dim, bold}),
		};
	});
