// What a space's agent can be launched on, by name. The agent switch reads its
// old and new agents through this alone, so it doesn't know where they are
// defined: under agent_profiles, or in brigade's roster.

import {
	checkAgentProfile,
	getNamedAgentProfile,
	getSpaceAgentProfile,
	recordedAgentProfile,
	whyUndefined,
	type ResolvedAgentProfile,
} from './config.ts';
import type {ConfigRepository} from './config-repository.ts';
import type {SpaceStateDao} from './space-state.ts';

export type LaunchDefinition =
	| {kind: 'defined'; profile: ResolvedAgentProfile}
	| {kind: 'undefined'; reason: string};

export interface LaunchDefinitions {
	/**
	 * The definition called `name`, as space `key` launches on it. Its own
	 * name is that of the roster agent when `name` stands for one.
	 */
	named(key: string, name: string): LaunchDefinition;
	/** What the space's agent last ran on under `name`, on the account it had. */
	recorded(key: string, name: string): LaunchDefinition;
	/** The one a space with no launch on record is given. */
	configured(key: string): LaunchDefinition;
}

export function configLaunchDefinitions(
	repository: Pick<ConfigRepository, 'current'>,
	spaceState: Pick<SpaceStateDao, 'read' | 'rosterLaunches'>,
): LaunchDefinitions {
	const none = {
		kind: 'undefined',
		reason: "the config can't be used; see pappardelle config check",
	} as const;
	const launchedFor = (key: string) => {
		const state = spaceState.read(key);
		return {key, issueTitle: state?.issueTitle, profile: state?.profile};
	};

	return {
		named(key, name) {
			const {config} = repository.current();
			if (!config) return none;
			const check = checkAgentProfile(config, name);
			return check.kind === 'unknown'
				? {kind: 'undefined', reason: check.message}
				: {
						kind: 'defined',
						profile: getNamedAgentProfile(config, name, launchedFor(key)),
					};
		},
		recorded(key, name) {
			const {config} = repository.current();
			if (!config) return none;
			const roster = spaceState.rosterLaunches(key).get(name);
			const profile = recordedAgentProfile(
				config,
				{name, roster},
				launchedFor(key),
			);
			return profile
				? {kind: 'defined', profile}
				: {
						kind: 'undefined',
						reason: `${name}, ${whyUndefined(config, {name, roster})}`,
					};
		},
		configured(key) {
			const {config} = repository.current();
			if (!config) return none;
			const {agentProfile: _lastRun, ...state} = spaceState.read(key) ?? {};
			return {
				kind: 'defined',
				profile: getSpaceAgentProfile(config, key, state),
			};
		},
	};
}
