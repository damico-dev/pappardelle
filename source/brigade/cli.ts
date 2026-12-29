// The port over the `brigade` command line.

import type {z} from 'zod';
import {errorMessage} from '../error-message.ts';
import type {ConfigSnapshot} from '../config-repository.ts';
import {createLogger} from '../logger.ts';
import {envOutsideSpaces, envWithout} from '../spawn-env.ts';
import {
	processFailure,
	runTiedProcess,
	succeeded,
	type ProcessOutcome,
} from '../subprocess.ts';
import {READ_TIMEOUT_MS, REFRESH_TIMEOUT_MS} from './limits.ts';
import {OPEN_PROBE, UNKNOWN_COMMAND_EXIT} from './open.ts';
import type {Brigade, BrigadeOutcome} from './port.ts';
import {agentsReport, capacityReport, runsReport} from './schema.ts';

const log = createLogger('brigade');

type BrigadeTimeouts = {readTimeoutMs?: number; refreshTimeoutMs?: number};

/**
 * What a config has of brigade, valid or not: a roster newer than the kept one
 * may be what makes it valid. With the switch off, or no brigade found when the
 * config was read, nothing is ever started.
 */
export function openBrigade(
	{roster, brigade}: Pick<ConfigSnapshot, 'roster' | 'brigade'>,
	env: NodeJS.ProcessEnv,
	timeouts?: BrigadeTimeouts,
): Brigade {
	if (roster.kind === 'off') return answering({kind: 'off'});
	if (brigade.kind !== 'installed') return answering({kind: 'not-installed'});
	return brigadeCli(brigade.path, env, timeouts);
}

const answering = (
	outcome: Exclude<BrigadeOutcome<never>, {kind: 'read'}>,
): Brigade => ({
	capacity: async () => outcome,
	activeRuns: async () => outcome,
	canOpen: async () => 'unknown',
});

export function brigadeCli(
	executable: string,
	env: NodeJS.ProcessEnv,
	{
		readTimeoutMs = READ_TIMEOUT_MS,
		refreshTimeoutMs = REFRESH_TIMEOUT_MS,
	}: BrigadeTimeouts = {},
): Brigade {
	/**
	 * Away from any space: a refresh starts the harnesses, whose hooks would
	 * report as the space it was run in. The temp directory can be inside one.
	 */
	const run = async (
		args: readonly string[],
		timeoutMs: number,
	): Promise<ProcessOutcome> =>
		runTiedProcess(executable, args, {
			cwd: '/',
			env: envWithout(envOutsideSpaces(env), ['REX_']),
			timeoutMs,
		});

	const read = async <Report>(
		args: readonly string[],
		schema: z.ZodType<Report>,
		timeoutMs = readTimeoutMs,
	): Promise<BrigadeOutcome<Report>> => {
		const outcome = await run(args, timeoutMs);
		if (outcome.kind === 'not-found') return {kind: 'not-installed'};
		const command = `brigade ${args.join(' ')}`;
		if (!succeeded(outcome))
			return unreadable(
				`${command}: ${processFailure(outcome)}`,
				outcome.kind === 'timed-out',
			);
		return parseReport(command, outcome.stdout, schema);
	};

	return {
		async capacity({refresh = false} = {}) {
			const until = Date.now() + refreshTimeoutMs;
			const capacityRead = read(
				['capacity', ...(refresh ? ['--refresh'] : []), '--json'],
				capacityReport,
				refresh ? refreshTimeoutMs : undefined,
			);
			if (refresh) {
				const refreshed = await capacityRead;
				if (refreshed.kind !== 'read') return refreshed;
			}

			// Only the agents say which harness runs on an account.
			const [capacityOutcome, agentsOutcome] = await Promise.all([
				capacityRead,
				read(
					['agents', '--json'],
					agentsReport,
					refresh
						? Math.max(1, Math.min(readTimeoutMs, until - Date.now()))
						: undefined,
				),
			]);
			if (capacityOutcome.kind !== 'read') return capacityOutcome;
			if (agentsOutcome.kind !== 'read') return agentsOutcome;
			const {accounts, refresh_failures: refreshFailures} =
				capacityOutcome.reading;
			const {agents} = agentsOutcome.reading;
			return {kind: 'read', reading: {accounts, agents, refreshFailures}};
		},
		activeRuns: async () => read(['runs', '--json'], runsReport),
		async canOpen() {
			const outcome = await run(OPEN_PROBE, readTimeoutMs);
			if (succeeded(outcome)) return 'yes';
			// Any other failure is of a brigade that can't answer now.
			return outcome.kind === 'exited' && outcome.code === UNKNOWN_COMMAND_EXIT
				? 'no'
				: 'unknown';
		},
	};
}

function parseReport<Report>(
	command: string,
	stdout: string,
	schema: z.ZodType<Report>,
): BrigadeOutcome<Report> {
	let json: unknown;
	try {
		json = JSON.parse(stdout);
	} catch (error) {
		return unreadable(`${command} printed no JSON: ${errorMessage(error)}`);
	}

	const parsed = schema.safeParse(json);
	if (parsed.success) return {kind: 'read', reading: parsed.data};
	const [issue] = parsed.error.issues;
	return unreadable(
		`${command} printed JSON Pappardelle can't read: ${issue!.path.join('.')}: ${issue!.message}`,
	);
}

function unreadable(
	reason: string,
	timedOut = false,
): Extract<BrigadeOutcome<never>, {kind: 'unreadable'}> {
	log.warn(reason);
	return {kind: 'unreadable', reason, ...(timedOut && {timedOut})};
}
