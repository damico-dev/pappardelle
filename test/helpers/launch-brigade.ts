import type {LaunchBrigade} from '../../source/brigade/launch.ts';

/** Brigade as a launch finds it with the switch off. */
export const NO_BRIGADE: LaunchBrigade = {
	read: async () => ({outcome: {kind: 'off'}, open: 'unknown'}),
	refresh: async () => ({kind: 'off'}),
	now: () => Date.now(),
};
