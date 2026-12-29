// `pappardelle capacity`: what each brigade account has left, and the room
// that gives each agent of its roster and each agent profile of the config.

import {parseArgs} from 'node:util';
import {openBrigade} from './brigade/cli.ts';
import {capacityJson, formatCapacity} from './brigade/format.ts';
import type {Brigade} from './brigade/port.ts';
import {profileRooms} from './brigade/profile-rooms.ts';
import {agentRooms} from './brigade/room.ts';
import {CAPACITY_HELP, CAPACITY_USAGE} from './cli-args.ts';
import {
	currentConfig,
	requireConfig,
	type ConfigRepository,
	type ConfigSnapshot,
} from './config-repository.ts';
import {errorMessage} from './error-message.ts';

export type CapacityCommandDeps = {
	snapshot: () => Promise<ConfigSnapshot>;
	brigade: (snapshot: ConfigSnapshot) => Brigade;
	now: () => number;
	out: (text: string) => void;
	err: (text: string) => void;
};

/**
 * Exit codes: 0 printed, 1 brigade can't be read, 2 usage, 3 when the config
 * can't be read.
 */
export async function runCapacityCommand(
	args: string[],
	deps: CapacityCommandDeps,
): Promise<number> {
	let options: {json?: boolean; refresh?: boolean; help?: boolean};
	try {
		options = parseArgs({
			args,
			options: {
				json: {type: 'boolean'},
				refresh: {type: 'boolean'},
				help: {type: 'boolean', short: 'h'},
			},
		}).values;
	} catch (error) {
		deps.err(errorMessage(error));
		deps.err(CAPACITY_USAGE);
		return 2;
	}

	if (options.help) {
		deps.out(CAPACITY_HELP);
		return 0;
	}

	const snapshot = await deps.snapshot();
	let config;
	try {
		config = requireConfig(snapshot);
	} catch (error) {
		deps.err(`Could not read the config: ${errorMessage(error)}`);
		return 3;
	}

	const outcome = await deps
		.brigade(snapshot)
		.capacity({refresh: options.refresh ?? false});
	const report = {
		outcome,
		agents: outcome.kind === 'read' ? agentRooms(outcome.reading.agents) : [],
		profiles: profileRooms(config, outcome),
	};
	deps.out(
		options.json
			? JSON.stringify(capacityJson(report, deps.now()), null, 2)
			: formatCapacity(report, deps.now()),
	);
	if (outcome.kind !== 'unreadable') return 0;
	deps.err(outcome.reason);
	return 1;
}

export function defaultCapacityCommandDeps(
	openConfig: () => Promise<ConfigRepository>,
): CapacityCommandDeps {
	return {
		snapshot: async () => currentConfig(openConfig),
		brigade: snapshot => openBrigade(snapshot, process.env),
		now: () => Date.now(),
		out: text => console.log(text),
		err: text => console.error(text),
	};
}
