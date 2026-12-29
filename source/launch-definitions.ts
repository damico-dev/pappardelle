// What a space's agent can be launched on, by name. The agent switch reads its
// old and new agents through this alone, so it doesn't know where they are
// defined: today under agent_profiles.

import {
	checkAgentProfile,
	getNamedAgentProfile,
	getSpaceAgentProfile,
	unknownAgentProfileMessage,
	type ResolvedAgentProfile,
} from './config.ts';
import type {ConfigRepository} from './config-repository.ts';
import type {SpaceStateDao} from './space-state.ts';

export type LaunchDefinition =
	| {kind: 'defined'; profile: ResolvedAgentProfile}
	| {kind: 'undefined'; reason: string};

export interface LaunchDefinitions {
	/** The definition called `name`, as space `key` launches on it. */
	named(key: string, name: string): LaunchDefinition;
	/** The one a space with no launch on record is given. */
	configured(key: string): LaunchDefinition;
}

export function configLaunchDefinitions(
	repository: Pick<ConfigRepository, 'current'>,
	spaceState: Pick<SpaceStateDao, 'read'>,
): LaunchDefinitions {
	const none = {
		kind: 'undefined',
		reason: "the config can't be used; see pappardelle config check",
	} as const;
	return {
		named(key, name) {
			const {config} = repository.current();
			if (!config) return none;
			const check = checkAgentProfile(config, name);
			if (check.kind === 'unknown')
				return {
					kind: 'undefined',
					reason: unknownAgentProfileMessage(name, check.names),
				};
			const state = spaceState.read(key);
			return {
				kind: 'defined',
				profile: getNamedAgentProfile(
					config,
					name,
					state?.issueTitle,
					state?.profile,
				),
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
