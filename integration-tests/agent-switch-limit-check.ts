// Agent switches that start from a usage limit, with stub agents: a Claude, a
// Codex and an agy space each stopped at its account's limit, with a queued
// message, an after_limit job and text the user had not sent, switches to the
// next. In the last one the new agent is at its limit too.
//
//   bun scripts/integration-tests.ts agent-switch-limit [--backend=rex]

import assert from 'node:assert/strict';
import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {agentsReport, capacityReport} from '../test/helpers/brigade-reports.ts';
import {untilSeen} from './program-status-harness.ts';
import {KEY, withSwitchFixture} from './switch-agent-fixture.ts';

const RESETS = new Date(Date.now() + 2 * 3_600_000);
RESETS.setSeconds(0, 0);
const unsent = (profile: string) => `half a thought for ${profile}`;

await withSwitchFixture({brigade: {enabled: true}}, async fixture => {
	const {harness, plan, daos, runs, nextRun, cli, switchTo} = fixture;
	const save = (name: string, text: unknown) => {
		writeFileSync(
			path.join(harness.root, name),
			typeof text === 'string' ? text : JSON.stringify(text),
		);
	};

	save('resets', RESETS.toISOString());
	save('capacity.json', capacityReport());
	save('agents.json', agentsReport());
	const now = Math.floor(Date.now() / 1000);
	save(
		'fresh.json',
		agentsReport({
			opus: {
				state: 'limited',
				limit: {
					since: now,
					message: 'session limit',
					until: RESETS.getTime() / 1000,
				},
				quotas_read_at: now + 3600,
			},
		}),
	);

	const jobs = () => daos.schedules.list().filter(({key}) => key === KEY);
	/** Stops the running agent at its limit, with work waiting for the reset. */
	const stopAtLimit = async () => {
		process.kill(runs().at(-1)!.pid, 'SIGUSR1');
		await untilSeen(
			async () => {
				const {text} = await cli('state', KEY, '--json');
				return text;
			},
			text =>
				text.includes('"state": "usage_limit"') &&
				text.includes(`"resetAt": "${RESETS.toISOString()}"`),
			'the space reads as at its limit',
			30_000,
		);
		const listed = await cli('spaces', '--json');
		assert.match(listed.text, /"status": "usage_limit"/);
		const queued = await cli('queue', KEY, 'use oak for the door');
		assert.equal(queued.status, 0, queued.text);
		const scheduled = await cli('schedule', KEY, '--after-limit');
		assert.equal(scheduled.status, 0, scheduled.text);
		assert.deepEqual(
			jobs().map(job => job.kind === 'after_limit' && job.at),
			[new Date(RESETS.getTime() + 60_000).toISOString()],
		);
	};

	await fixture.open('Paint the shed red');
	const steps = [
		['opus', 'sol'],
		['sol', 'neon'],
		['neon', 'opus'],
	] as const;
	for (const [index, [from, to]] of steps.entries()) {
		await stopAtLimit();
		const switched = await switchTo(to);
		assert.equal(switched.status, 0, switched.text);
		const {handoff} = await nextRun(index + 1, to);
		for (const said of [
			`usage limit, which resets ${RESETS.toISOString()}`,
			'use oak for the door',
			unsent(from),
		])
			assert.ok(handoff?.includes(said), `${said} is not in:\n${handoff}`);
		assert.deepEqual(jobs(), [], 'the wake-up of the old account is dropped');
		console.log(
			`PASS a space whose ${from} is at its usage limit switches to ${to}, told of the reset, the queued message and the unsent text`,
		);
	}

	await stopAtLimit();
	const [waiting] = jobs();
	plan({sol: 'limit', opus: 'take-up'});
	const refused = await switchTo('sol');
	assert.equal(refused.status, 1, refused.text);
	assert.match(refused.text, /back on opus: sol did not take over/);
	assert.match(refused.text, /usage limit is reached/);
	assert.ok(refused.text.includes(unsent('opus')), refused.text);
	const returned = await nextRun(5, 'opus');
	assert.equal(returned.sessionId, runs()[0]!.sessionId);
	assert.deepEqual(jobs(), [waiting]);
	console.log(
		'PASS with the new agent at its limit too, the old one is back and still goes on after its own limit',
	);
});
