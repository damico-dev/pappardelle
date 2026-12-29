// Agent switches end to end, with stub agents: a space switches from Claude
// to Codex and back, to a copy of its conversation, to an agent that can't start,
// to one that never takes the handoff up, to one that works without confirming
// and to one that asks for permission first. The switch, its detached process and the handoff verbs are the
// real CLI, and the sessions are recorded by the real hooks.
//
//   bun scripts/integration-tests.ts agent-switch [--backend=rex]

import assert from 'node:assert/strict';
import {existsSync, readFileSync} from 'node:fs';
import {once} from 'node:events';
import {homedir} from 'node:os';
import path from 'node:path';
import {
	ensuredRunning,
	prepareAgentLaunch,
	resolveSpaceLaunch,
	storedLaunchOf,
} from '../source/agent-launch.ts';
import {MAIN_WORKTREE_KEY} from '../source/space-utils.ts';
import {isPidAlive} from '../source/file-lock.ts';
import {untilSeen} from './program-status-harness.ts';
import {KEY, withSwitchFixture} from './switch-agent-fixture.ts';

await withSwitchFixture({}, async fixture => {
	const {
		main,
		plan,
		repo,
		daos,
		config,
		runtime,
		runs,
		nextRun,
		space,
		context,
		run,
		cli,
		switchTo,
		recorded,
	} = fixture;
	const opus = await fixture.open('Paint the shed red');
	const companion = async () => runtime.companionPanes.list(space);
	const before = JSON.stringify(await companion());
	const refused = await switchTo('nobody');
	assert.equal(refused.status, 1, refused.text);
	assert.ok(isPidAlive(opus.pid));

	const toSol = await switchTo('sol', '--note', 'mind the paint');
	assert.equal(toSol.status, 0, toSol.text);
	const sol = await nextRun(1, 'sol');
	assert.ok(sol.accepted);
	for (const said of [
		'Paint the shed red',
		'All four walls',
		'opus did the first step',
		'half-done.txt',
		'mind the paint',
	])
		assert.ok(
			sol.handoff?.includes(said),
			`${said} is not in:\n${sol.handoff}`,
		);
	assert.ok(!isPidAlive(opus.pid), 'the old agent has ended');
	assert.equal(recorded(), 'sol');
	assert.equal(JSON.stringify(await companion()), before);
	console.log(
		'PASS a space switches to another CLI with its handoff, companion left alone',
	);

	const back = await switchTo('opus');
	assert.equal(back.status, 0, back.text);
	const again = await nextRun(2, 'opus');
	assert.equal(again.sessionId, opus.sessionId, 'its own conversation goes on');
	assert.ok(again.handoff?.includes('sol went on with the work'));
	assert.ok(again.handoff?.includes('mind the paint'));
	assert.ok(!again.handoff?.includes('opus did the first step'));
	console.log(
		'PASS switching back resumes the first agent with what the second did',
	);

	const copy = await switchTo('sonnet');
	assert.equal(copy.status, 0, copy.text);
	const sonnet = await nextRun(3, 'sonnet');
	assert.ok(sonnet.args.includes(opus.sessionId), sonnet.args.join(' '));
	assert.notEqual(sonnet.sessionId, opus.sessionId);
	console.log(
		'PASS a profile of the same CLI goes on with a copy of the conversation',
	);

	plan({sonnet: 'take-up', sol: 'fail', neon: 'ignore', opus: 'works'});
	const failing = await switchTo('sol');
	assert.equal(failing.status, 1, failing.text);
	assert.match(failing.text, /back on sonnet/);
	const returned = await nextRun(4, 'sonnet');
	assert.equal(returned.sessionId, sonnet.sessionId);
	assert.equal(recorded(), 'sonnet');
	console.log('PASS an agent that cannot start gives the space back');

	const ignoring = switchTo('neon');
	const neon = await nextRun(5, 'neon');
	const listed = await cli('spaces', '--json');
	assert.match(listed.text, /"to": "neon"/);
	const typed = await cli('send', KEY, 'hello');
	assert.notEqual(typed.status, 0);
	assert.match(typed.text, /switching to another agent/);
	const ignored = await ignoring;
	assert.equal(ignored.status, 1, ignored.text);
	assert.match(ignored.text, /back on sonnet/);
	assert.ok(!isPidAlive(neon.pid));
	const kept = await nextRun(6, 'sonnet');
	assert.equal(kept.sessionId, sonnet.sessionId);
	console.log(
		'PASS an agent that never takes the handoff up is ended, and the old one is back',
	);

	const worked = await switchTo('opus');
	assert.equal(worked.status, 1, worked.text);
	assert.match(worked.text, /had already done work/);
	assert.ok(isPidAlive(runs().at(-1)!.pid));
	assert.equal(recorded(), 'opus');
	assert.equal(JSON.stringify(await companion()), before);
	console.log('PASS an agent that worked without confirming is left running');

	plan({neon: 'ignore'});
	const begun = await switchTo('neon', '--no-wait');
	assert.equal(begun.status, 0, begun.text);
	const orphan = await nextRun(8, 'neon');
	await untilSeen(
		() => daos.agentSwitches.list(KEY).at(-1)?.phase,
		phase => phase === 'awaiting',
		'the new agent runs',
		60_000,
	);
	process.kill(daos.agentSwitches.list(KEY).at(-1)!.runner!.pid, 'SIGKILL');
	const cut = await untilSeen(
		async () => {
			const {text} = await cli('spaces', '--json');
			return text;
		},
		text => text.includes('"cutOff": true'),
		'spaces shows the switch was cut off',
		60_000,
	);
	assert.match(cut, /"to": "neon"/);
	assert.ok(isPidAlive(orphan.pid));
	let orphanRead = '';
	for (let page = 1; ; page++) {
		const read = await cli(
			'handoff',
			'read',
			`--space=${KEY}`,
			`--page=${page}`,
		);
		if (read.status !== 0) break;
		orphanRead += read.text;
	}

	assert.ok(orphanRead.includes('mind the paint'), 'an earlier note is kept');

	const settled = await cli(
		'handoff',
		'accept',
		`--space=${KEY}`,
		'--task=paint',
		'--next-step=the roof',
	);
	assert.equal(settled.status, 0, settled.text);
	await untilSeen(
		() => daos.agentSwitches.list(KEY).at(-1)?.outcome?.kind,
		kind => kind === 'taken-up',
		'a new process settles the switch',
		60_000,
	);
	console.log(
		'PASS a switch whose process died shows as cut off until the new agent takes it up',
	);

	// Closed, then opened by hand, which registers no space.
	await runtime.kill(space);
	await daos.registry.remove(KEY);
	plan({sonnet: 'take-up'});
	const reopened = await cli(
		'switch-agent',
		'--reopen',
		'--agent-profile',
		'sonnet',
		'--',
		KEY,
	);
	assert.equal(reopened.status, 0, reopened.text);
	await untilSeen(
		() => daos.agentSwitches.list(KEY).at(-1)?.outcome?.kind,
		kind => kind === 'taken-up',
		'the reopened space is taken up',
		60_000,
	);
	const opened = await nextRun(9, 'sonnet');
	assert.ok(opened.handoff?.includes('by-opus.txt'), `${opened.handoff}`);
	console.log('PASS a closed space opens on another agent with its handoff');

	// As idow does once the space is open.
	await daos.registry.add(KEY);
	plan({chef: 'compose', opus: 'ask'});
	const chefSpace = {repo, key: MAIN_WORKTREE_KEY};
	const chefLaunch = resolveSpaceLaunch(
		MAIN_WORKTREE_KEY,
		undefined,
		config.current().load,
		storedLaunchOf(MAIN_WORKTREE_KEY, daos),
		repo,
	);
	assert.ok(chefLaunch.kind === 'launch');
	const chefUp = await runtime.ensureAgent(chefSpace, {
		kind: 'start',
		prepare: async () =>
			prepareAgentLaunch(chefSpace, chefLaunch.agent, {
				...context,
				worktreePath: async () => main,
			}),
	});
	assert.ok(ensuredRunning(chefUp), JSON.stringify(chefUp));
	const chef = await nextRun(10, 'chef');
	const wake = run(['watch', '--wake'], {PAPPARDELLE_SPACE: 'main'});
	let wakeSaid = '';
	const hear = (chunk: unknown) => {
		wakeSaid += String(chunk);
	};

	const wakeEnded = once(wake, 'close');
	wake.stdout.on('data', hear);
	wake.stderr.on('data', hear);
	try {
		await untilSeen(
			() => wakeSaid,
			Boolean,
			'the wake loop has looked',
			30_000,
		);
		const asking = switchTo('opus');
		const heard = path.join(
			homedir(),
			'.claude/projects/stub',
			`${chef.sessionId}.jsonl`,
		);
		await untilSeen(
			() => (existsSync(heard) ? readFileSync(heard, 'utf8') : ''),
			said => said.includes(`${KEY} permission`),
			`the sous-chef is woken for the prompt (${wakeSaid})`,
			60_000,
		);
		assert.ok(await daos.agentSwitches.underWay(KEY));
		const answered = await cli('answer', KEY, '--option', '1');
		assert.equal(answered.status, 0, answered.text);
		const asked = await asking;
		assert.equal(asked.status, 0, asked.text);
		const answeredRun = runs().at(-1)!;
		assert.equal(answeredRun.profile, 'opus');
		assert.equal(answeredRun.answered, '1');
		assert.ok(answeredRun.accepted);
	} finally {
		wake.stdin.end();
		await wakeEnded;
	}

	console.log(
		'PASS a prompt of the new agent wakes the sous-chef and is answered while the switch waits',
	);

	await runtime.kill(chefSpace);
});
