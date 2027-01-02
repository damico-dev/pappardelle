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
import type {AccountsReading, Brigade, BrigadeOutcome} from './port.ts';
import {agentsReport, capacityReport, runsReport} from './schema.ts';

const log = createLogger('brigade');

type BrigadeOptions = {
	readTimeoutMs?: number;
	refreshTimeoutMs?: number;
	/** Told why a read failed; logs it as a warning when absent. */
	onUnreadable?: (reason: string) => void;
};

/**
 * What a config has of brigade, valid or not: a roster newer than the kept one
 * may be what makes it valid. With the switch off, or no brigade found when the
 * config was read, nothing is ever started.
 */
export function openBrigade(
	{roster, brigade}: Pick<ConfigSnapshot, 'roster' | 'brigade'>,
	env: NodeJS.ProcessEnv,
	options?: BrigadeOptions,
): Brigade {
	if (roster.kind === 'off') return answering({kind: 'off'});
	if (brigade.kind !== 'installed') return answering({kind: 'not-installed'});
	return brigadeCli(brigade.path, env, options);
}

const answering = (
	outcome: Exclude<BrigadeOutcome<never>, {kind: 'read'}>,
): Brigade => ({
	capacity: async () => outcome,
	accounts: async () => outcome,
	activeRuns: async () => outcome,
	canOpen: async () => 'unknown',
});

export function brigadeCli(
	executable: string,
	env: NodeJS.ProcessEnv,
	{
		readTimeoutMs = READ_TIMEOUT_MS,
		refreshTimeoutMs = REFRESH_TIMEOUT_MS,
		onUnreadable = reason => {
			log.warn(reason);
		},
	}: BrigadeOptions = {},
): Brigade {
	/**
	 * Away from any space: a refresh starts the harnesses, whose hooks would
	 * report as the space it was run in. The temp directory can be inside one.
	 */
	const run = async (
		args: readonly string[],
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<ProcessOutcome> =>
		runTiedProcess(executable, args, {
			cwd: '/',
			env: envWithout(envOutsideSpaces(env), ['REX_']),
			timeoutMs,
			signal,
		});

	const read = async <Report>(
		args: readonly string[],
		schema: z.ZodType<Report>,
		{
			timeoutMs = readTimeoutMs,
			signal,
		}: {timeoutMs?: number; signal?: AbortSignal} = {},
	): Promise<BrigadeOutcome<Report>> => {
		const outcome = await run(args, timeoutMs, signal);
		if (outcome.kind === 'not-found') return {kind: 'not-installed'};
		const command = `brigade ${args.join(' ')}`;
		const parsed: BrigadeOutcome<Report> = succeeded(outcome)
			? parseReport(command, outcome.stdout, schema)
			: {
					kind: 'unreadable',
					reason: `${command}: ${processFailure(outcome)}`,
					...(outcome.kind === 'timed-out' && {timedOut: true}),
				};
		if (parsed.kind === 'unreadable') onUnreadable(parsed.reason);
		return parsed;
	};

	const readAccounts = async (
		refresh: boolean,
		signal?: AbortSignal,
	): Promise<BrigadeOutcome<AccountsReading>> => {
		const outcome = await read(
			['capacity', ...(refresh ? ['--refresh'] : []), '--json'],
			capacityReport,
			{timeoutMs: refresh ? refreshTimeoutMs : undefined, signal},
		);
		if (outcome.kind !== 'read') return outcome;
		const {accounts, refresh_failures: refreshFailures} = outcome.reading;
		return {kind: 'read', reading: {accounts, refreshFailures}};
	};

	return {
		async capacity({refresh = false} = {}) {
			const until = Date.now() + refreshTimeoutMs;
			const accountsRead = readAccounts(refresh);
			if (refresh) {
				const refreshed = await accountsRead;
				if (refreshed.kind !== 'read') return refreshed;
			}

			// Only the agents say which harness runs on an account.
			const [accountsOutcome, agentsOutcome] = await Promise.all([
				accountsRead,
				read(['agents', '--json'], agentsReport, {
					timeoutMs: refresh
						? Math.max(1, Math.min(readTimeoutMs, until - Date.now()))
						: undefined,
				}),
			]);
			if (accountsOutcome.kind !== 'read') return accountsOutcome;
			if (agentsOutcome.kind !== 'read') return agentsOutcome;
			const {agents} = agentsOutcome.reading;
			return {kind: 'read', reading: {...accountsOutcome.reading, agents}};
		},
		accounts: async ({refresh = false, signal} = {}) =>
			readAccounts(refresh, signal),
		activeRuns: async ({signal} = {}) =>
			read(['runs', '--json'], runsReport, {signal}),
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
		return {
			kind: 'unreadable',
			reason: `${command} printed no JSON: ${errorMessage(error)}`,
		};
	}

	const parsed = schema.safeParse(json);
	if (parsed.success) return {kind: 'read', reading: parsed.data};
	const [issue] = parsed.error.issues;
	return {
		kind: 'unreadable',
		reason: `${command} printed JSON Pappardelle can't read: ${issue!.path.join('.')}: ${issue!.message}`,
	};
}
