// While an agent switch is under way, only the switch starts the space's agent
// and types to it. Everything else that would, the rail showing the space, a
// partner or idow reopening it, a scheduled message, goes through the runtime,
// so it is held back there, once for every backend.

import {SWITCHING} from './agent-launch.ts';
import type {AgentSwitchDao} from './agent-switch.ts';
import type {TerminalRuntime} from './backend-port.ts';

export function withSwitchHold(
	runtime: TerminalRuntime,
	switches: Pick<AgentSwitchDao, 'underWay'>,
): TerminalRuntime {
	const held = async (key: string) => (await switches.underWay(key)) !== null;
	return {
		...runtime,
		switching: async ({key}) => held(key),
		async ensureAgent(space, start, signal) {
			if (start.kind !== 'start' || start.forSwitch)
				return runtime.ensureAgent(space, start, signal);
			if (await held(space.key))
				return runtime.ensureAgent(space, SWITCHING, signal);
			return runtime.ensureAgent(
				space,
				{
					...start,
					// Asked again: a switch may have begun while the launch was prepared.
					async prepare() {
						const prepared = await start.prepare();
						return (await held(space.key))
							? {kind: 'failed', reason: 'an agent switch is under way'}
							: prepared;
					},
				},
				signal,
			);
		},
	};
}
