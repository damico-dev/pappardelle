// What has to hold before a batch of real runs starts: room on every account
// they use, and no login that is due to be refreshed while they run.

import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {homedir} from 'node:os';
import {LOW_SHARE} from '../../source/brigade/limits.ts';
import type {BrigadeAgent} from '../../source/brigade/port.ts';
import {agentsReport, capacityReport} from '../../source/brigade/schema.ts';
import {REFRESHED, loginDue} from './login-due.ts';

const MINUTE_MS = 60_000;
/** No run takes longer: it is ended then. */
export const RUN_MS = 15 * MINUTE_MS;
/** How long before its time a CLI may already refresh its login. */
const EARLY_MS = 15 * MINUTE_MS;
const WAIT_FOR_LOGIN_MS = 60 * MINUTE_MS;

function brigade(...args: string[]): unknown {
	const ran = spawnSync('brigade', [...args, '--json'], {encoding: 'utf8'});
	assert.equal(ran.status, 0, ran.stderr);
	return JSON.parse(ran.stdout);
}

export const brigadeAgents = (): BrigadeAgent[] =>
	agentsReport.parse(brigade('agents')).agents;

/**
 * Whether every account in `used` has room, by quotas read just now. One that
 * can't be read has none.
 */
export function haveRoom(used: ReadonlySet<string>): boolean {
	const askedAt = Date.now();
	const {accounts, refresh_failures: failures} = capacityReport.parse(
		brigade('capacity', '--refresh'),
	);
	const full = [...used].flatMap(name => {
		const account = accounts.find(found => found.name === name);
		const failure = failures.find(failed => failed.account === name);
		if (failure) return [`${name}: not read, ${failure.message}`];
		// brigade gives whole seconds.
		if (!account?.quotasReadAt || account.quotasReadAt < askedAt - 1000)
			return [`${name}: its quotas were not read`];
		if (account.quotas.length === 0) return [`${name}: it gives no quotas`];
		if (account.limits.length > 0) return [`${name}: at a limit`];
		return account.quotas
			.filter(quota => !(quota.used < LOW_SHARE))
			.map(quota => `${name}: ${quota.name} at ${quota.used * 100}%`);
	});
	for (const line of full) console.log(`STOP ${line}`);
	return full.length === 0;
}

/**
 * Whether no login is due while a batch runs. One that is gets an hour for the
 * user's own sessions to refresh it.
 */
export async function loginsLast(): Promise<boolean> {
	const giveUp = Date.now() + WAIT_FOR_LOGIN_MS;
	for (;;) {
		const dues = REFRESHED.map(cli => ({cli, due: loginDue(cli, homedir())}));
		const soon = dues.filter(
			({due}) => due === null || due.getTime() < Date.now() + RUN_MS + EARLY_MS,
		);
		console.log(
			`logins due: ${dues.map(({cli, due}) => `${cli} ${due?.toISOString() ?? 'unknown'}`).join(', ')}`,
		);
		if (soon.length === 0) return true;
		if (soon.some(({due}) => due === null) || Date.now() > giveUp) {
			console.log(
				`STOP ${soon.map(({cli}) => cli).join(' and ')} could refresh the login during a batch`,
			);
			return false;
		}

		await Bun.sleep(5 * MINUTE_MS);
	}
}
