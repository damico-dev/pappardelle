// The part of brigade's roster that decides which names a config may launch.
//
// It is kept in a file beside the home config: whether a config is valid
// depends on it, and a process that reads the config neither runs brigade nor
// has the state database ready.

import {chmod, mkdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {z} from 'zod';
import {isDeepStrictEqual} from '../deep-equal.ts';
import {errorMessage} from '../error-message.ts';
import {createLogger} from '../logger.ts';
import {AGENT_CLASSES, type AgentClass} from './agent-class.ts';
import type {
	Brigade,
	BrigadeAgent,
	BrigadeOutcome,
	CapacityReading,
} from './port.ts';

const log = createLogger('brigade');

/** The harnesses Pappardelle can run a space on through `brigade open`. */
export const ROSTER_HARNESSES = ['claude', 'codex', 'agy'] as const;

export type RosterHarness = (typeof ROSTER_HARNESSES)[number];

/** An account a roster agent runs on, less what changes as it is used. */
export type RosterRoute = {
	account: string;
	harness: RosterHarness;
	model: string;
	/** The effort it runs at unless told otherwise; null for the harness's default. */
	effort: string | null;
	efforts: string[];
	builtIn: boolean;
};

export type RosterAgent = {
	name: string;
	agentClass: AgentClass | null;
	bestFor: string | null;
	/** In the order brigade tries them. */
	routes: RosterRoute[];
};

/** What a config has of brigade's roster. */
export type KeptRoster =
	/** `brigade.enabled` is off. */
	| {kind: 'off'}
	/** brigade was never read. */
	| {kind: 'none'}
	/** This brigade is too old to start a session for Pappardelle. */
	| {kind: 'no-open'}
	| {kind: 'kept'; agents: RosterAgent[]};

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

const isRosterHarness = (harness: string): harness is RosterHarness =>
	(ROSTER_HARNESSES as readonly string[]).includes(harness);

/** The agents a space can run on, without those that only run on another harness. */
export const rosterOf = (agents: readonly BrigadeAgent[]): RosterAgent[] =>
	agents.flatMap(({name, agentClass, bestFor, routes}) => {
		const kept = routes.flatMap(
			({account, harness, model, effort, efforts, builtIn}): RosterRoute[] =>
				isRosterHarness(harness)
					? [{account, harness, model, effort, efforts, builtIn}]
					: [],
		);
		return kept.length > 0 ? [{name, agentClass, bestFor, routes: kept}] : [];
	});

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
	open: 'yes' | 'no' | 'unknown';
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
