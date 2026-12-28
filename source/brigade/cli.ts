// The port over the `brigade` command line.

import {tmpdir} from 'node:os';
import type {z} from 'zod';
import {errorMessage} from '../error-message.ts';
import type {ConfigSnapshot} from '../config-repository.ts';
import {envOutsideSpaces} from '../spawn-env.ts';
import {processFailure, runTiedProcess, succeeded} from '../subprocess.ts';
import type {Brigade, BrigadeOutcome} from './port.ts';
import {agentsReport, capacityReport, runsReport} from './schema.ts';

const READ_TIMEOUT_MS = 10_000;
// brigade asks every harness at once and gives each 60 s.
const REFRESH_TIMEOUT_MS = 90_000;

/**
 * What a config has of brigade. With the switch off, or no brigade found when
 * the config was read, nothing is ever started.
 */
export function openBrigade(
	{config, brigade}: Pick<ConfigSnapshot, 'config' | 'brigade'>,
	env: NodeJS.ProcessEnv,
): Brigade {
	if (config?.brigade?.enabled !== true) return answering({kind: 'off'});
	if (brigade.kind !== 'installed') return answering({kind: 'not-installed'});
	return brigadeCli(brigade.path, env);
}

const answering = (
	outcome: Exclude<BrigadeOutcome<never>, {kind: 'read'}>,
): Brigade => ({
	capacity: async () => outcome,
	activeRuns: async () => outcome,
});

export function brigadeCli(
	executable: string,
	env: NodeJS.ProcessEnv,
	{readTimeoutMs = READ_TIMEOUT_MS} = {},
): Brigade {
	/** Away from any space: a refresh starts the harnesses, whose hooks would report as the space it was run in. */
	const read = async <Report>(
		args: readonly string[],
		schema: z.ZodType<Report>,
		timeoutMs = readTimeoutMs,
	): Promise<BrigadeOutcome<Report>> => {
		const outcome = await runTiedProcess(executable, args, {
			cwd: tmpdir(),
			env: envOutsideSpaces(env),
			timeoutMs,
		});
		if (outcome.kind === 'not-found') return {kind: 'not-installed'};
		const command = `brigade ${args.join(' ')}`;
		if (!succeeded(outcome))
			return {
				kind: 'unreadable',
				reason: `${command}: ${processFailure(outcome)}`,
			};
		return parseReport(command, outcome.stdout, schema);
	};

	return {
		async capacity({refresh = false} = {}) {
			const capacity = read(
				['capacity', ...(refresh ? ['--refresh'] : []), '--json'],
				capacityReport,
				refresh ? REFRESH_TIMEOUT_MS : undefined,
			);
			// Asked after a refresh, so both tell of the same quotas.
			if (refresh) await capacity;
			// Only the agents say which harness runs on an account.
			const [accounts, agents] = await Promise.all([
				capacity,
				read(['agents', '--json'], agentsReport),
			]);
			if (accounts.kind !== 'read') return accounts;
			if (agents.kind !== 'read') return agents;
			return {
				kind: 'read',
				reading: {
					accounts: accounts.reading.accounts,
					agents: agents.reading.agents,
					refreshFailures: accounts.reading.refresh_failures,
				},
			};
		},
		activeRuns: async () => read(['runs', '--json'], runsReport),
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
