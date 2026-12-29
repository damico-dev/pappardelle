// While an agent switch is under way, only the switch starts the space's agent
// and types to it. Everything else that would, the rail showing the space, a
// partner or idow reopening it, a scheduled message, goes through the runtime,
// so it is held back there, once for every backend. The layouts start what they
// show without it, so the rail holds their starts itself (`holdStart`).

import {SWITCHING} from './agent-launch.ts';
import type {AgentSwitchDao} from './agent-switch.ts';
import type {StartPolicy, TerminalRuntime} from './backend-port.ts';

type Switches = Pick<AgentSwitchDao, 'underWay'>;

/** `start`, unless a switch of the space is under way or begins meanwhile. */
export async function holdStart(
	key: string,
	start: StartPolicy,
	switches: Switches,
): Promise<StartPolicy> {
	const held = async () => (await switches.underWay(key)) !== null;
	if (start.kind !== 'start' || start.forSwitch) return start;
	if (await held()) return SWITCHING;
	return {
		...start,
		// Asked again: a switch may have begun while the launch was prepared.
		async prepare() {
			const prepared = await start.prepare();
			return (await held())
				? {kind: 'failed', reason: 'an agent switch is under way'}
				: prepared;
		},
	};
}

export function withSwitchHold(
	runtime: TerminalRuntime,
	switches: Switches,
): TerminalRuntime {
	return {
		...runtime,
		switching: async ({key}) => (await switches.underWay(key)) !== null,
		async ensureAgent(space, start, signal) {
			return runtime.ensureAgent(
				space,
				await holdStart(space.key, start, switches),
				signal,
			);
		},
	};
}
