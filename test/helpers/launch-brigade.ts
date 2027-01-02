import type {CapacityFeed} from '../../source/brigade/capacity-feed.ts';
import type {LaunchBrigade} from '../../source/brigade/launch.ts';

const OFF = {kind: 'off'} as const;

/** Brigade as a launch finds it with the switch off. */
export const NO_BRIGADE: LaunchBrigade = {
	read: async () => ({outcome: {kind: 'off'}, open: 'unknown'}),
	refresh: async () => ({kind: 'off'}),
	now: () => Date.now(),
};

/** The capacity feed with the switch off. */
export const NO_CAPACITY: CapacityFeed = {
	current: () => OFF,
	now: () => Date.now(),
	subscribe: () => () => {},
	followRuns: () => () => {},
	async refresh() {},
	close() {},
};
