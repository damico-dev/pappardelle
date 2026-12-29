// brigade's roster as last read. It is kept in a file beside the home config:
// whether a config is valid depends on it, and a process that reads the config
// neither runs brigade nor has the state database ready.

import {chmod, mkdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {isDeepStrictEqual} from '../deep-equal.ts';
import {errorMessage} from '../error-message.ts';
import {createLogger} from '../logger.ts';
import {AGENT_CLASSES} from './agent-class.ts';
import type {
	Brigade,
	BrigadeOutcome,
	CanOpen,
	CapacityReading,
} from './port.ts';
import {ROSTER_HARNESSES, rosterOf, type KeptRoster} from './roster.ts';

const log = createLogger('brigade');

const rosterFile = z.object({
	open: z.boolean(),
	agents: z.array(
		z.object({
			name: z.string(),
			agentClass: z.enum(AGENT_CLASSES).nullable(),
			bestFor: z.string().nullable(),
			routes: z.array(
				z.object({
					account: z.string(),
					harness: z.enum(ROSTER_HARNESSES),
					model: z.string(),
					effort: z.string().nullable(),
					efforts: z.array(z.string()),
					builtIn: z.boolean(),
				}),
			),
		}),
	),
});

export const rosterPath = (homeConfigDir: string): string =>
	path.join(homeConfigDir, 'brigade-roster.json');

export async function readKeptRoster(file: string): Promise<KeptRoster> {
	let text: string;
	try {
		text = await Bun.file(file).text();
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
			log.warn(`Could not read ${file}: ${errorMessage(error)}`);
		return {kind: 'none'};
	}

	try {
		const {open, agents} = rosterFile.parse(JSON.parse(text));
		return open ? {kind: 'kept', agents} : {kind: 'no-open'};
	} catch (error) {
		log.warn(`Could not read ${file}: ${errorMessage(error)}`);
		return {kind: 'none'};
	}
}

async function keep(
	file: string,
	roster: z.infer<typeof rosterFile>,
): Promise<void> {
	const current = await Bun.file(file)
		.json()
		.catch(() => undefined);
	if (isDeepStrictEqual(current, roster)) return;
	const partial = `${file}.${process.pid}.${crypto.randomUUID()}`;
	try {
		await mkdir(path.dirname(file), {recursive: true});
		await writeFile(partial, `${JSON.stringify(roster, null, 2)}\n`, {
			mode: 0o600,
		});
		await chmod(partial, 0o600);
		await rename(partial, file);
	} catch (error) {
		log.warn(`Could not keep brigade's roster: ${errorMessage(error)}`);
		await rm(partial, {force: true});
	}
}

/** What brigade has now, and whether it can start a session of an agent. */
export type RosterRead = {
	outcome: BrigadeOutcome<CapacityReading>;
	open: CanOpen;
};

/**
 * Reads what brigade has now and keeps its roster in `file`. A read that
 * fails, or can't tell whether this brigade has `open`, leaves the last one.
 */
export async function readRoster(
	brigade: Pick<Brigade, 'capacity' | 'canOpen'>,
	file: string,
): Promise<RosterRead> {
	const [outcome, open] = await Promise.all([
		brigade.capacity(),
		brigade.canOpen(),
	]);
	if (outcome.kind === 'read' && open !== 'unknown')
		await keep(file, {
			open: open === 'yes',
			agents: rosterOf(outcome.reading.agents),
		});
	return {outcome, open};
}
