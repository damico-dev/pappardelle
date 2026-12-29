// What a change to the config files means for a running TUI.

import {getPaneWidths} from './config.ts';
import type {ConfigSnapshot} from './config-repository.ts';
import {isDeepStrictEqual} from './deep-equal.ts';

export type ReloadOutcome =
	| {kind: 'unchanged'}
	/** The rail keeps the last good config and says why the new one can't load. */
	| {kind: 'invalid'}
	| {kind: 'changed'; paneWidthsChanged: boolean};

/** The config without what is kept of brigade's roster, which no user edited. */
const inFiles = ({config}: ConfigSnapshot) =>
	config && {...config, roster: undefined};

export function reloadOutcome(
	previous: ConfigSnapshot,
	next: ConfigSnapshot,
): ReloadOutcome {
	if (next.load.kind === 'invalid') return {kind: 'invalid'};
	if (isDeepStrictEqual(inFiles(previous), inFiles(next)))
		return {kind: 'unchanged'};
	return {
		kind: 'changed',
		paneWidthsChanged: !isDeepStrictEqual(
			getPaneWidths(previous.config),
			getPaneWidths(next.config),
		),
	};
}
