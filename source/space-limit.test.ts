import {expect, test} from 'bun:test';
import {agentsReport} from '../test/helpers/brigade-reports.ts';
import {
	fakeBrigade,
	fakeBrigadeIn,
	type FakeBrigade,
} from '../test/helpers/fake-brigade.ts';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {untilValue} from '../test/helpers/wait.ts';
import type {AgentFacts} from './backend-port.ts';
import type {ClaudeStatusInfo} from './claude-status.ts';
import {openConfig} from './config-repository.ts';
import {railLimits} from './space-limit.ts';

const NOW = new Date(2026, 11, 28, 12, 0).getTime();
const LIMIT = "■ You've hit your usage limit. Try again at 4:28 PM.\n\n› ";
const READY = '› ';
const NO_HOOK: ClaudeStatusInfo = {status: 'unknown'};
const CLAUDE_LIMIT: ClaudeStatusInfo = {
	status: 'error',
	error: 'rate_limit',
	errorMessage: "You've hit your session limit · resets 3:45pm",
	lastUpdate: NOW - 1000,
};

/** A brigade whose routes on the claude account were read since the stop. */
const claudeRoutes = (route: Record<string, unknown>) => {
	const read = {...route, quotas_read_at: Math.floor(NOW / 1000)};
	return fakeBrigade({
		agents: agentsReport({fable: read, opus: read, haiku: read}),
	});
};

const factsAt = (updatedAt: number): AgentFacts => ({
	reported: {
		info: {status: 'idle', app: 'codex', source: 'osc'},
		authoritative: true,
		exited: false,
		atShell: false,
		generation: 'g',
		updatedAt,
	},
	cwd: null,
	currentCommand: null,
	exited: false,
	startedAtMs: NOW - 60_000,
	pid: 1,
});

async function rail({
	agent = 'codex',
	brigade,
	isOn = true,
}: {agent?: string; brigade?: FakeBrigade; isOn?: boolean} = {}) {
	let screen: string | null | Promise<string> = READY;
	let captures = 0;
	let at = NOW;
	const config = await openConfig(
		memoryConfigSource({
			project: `version: 1\nprofiles: {}\nbrigade: {enabled: ${isOn}}`,
			...(isOn && {
				brigade: brigade
					? {kind: 'installed', path: brigade.path}
					: {kind: 'unknown'},
				roster: {kind: 'none'},
			}),
		}),
	);
	const limits = railLimits({
		repoName: 'repo',
		runtime: {
			async capture() {
				captures++;
				const text = await screen;
				return text === null
					? {kind: 'unavailable', reason: 'busy'}
					: {kind: 'screen', text, styled: false};
			},
		},
		spaceState: {
			read: () => ({
				agentProfile: {name: agent, isClaude: agent === 'claude'},
			}),
		},
		config,
		now: () => new Date(at),
	});
	return {
		limits,
		captures: () => captures,
		show(text: string | Promise<string>) {
			screen = text;
		},
		failToShow() {
			screen = null;
		},
		stall() {
			screen = new Promise<never>(() => {});
		},
		pass(ms: number) {
			at += ms;
		},
	};
}

test('a screen that shows no limit is read again only after the agent reported again', async () => {
	const {limits, captures, pass} = await rail();
	const read = async (updatedAt: number) =>
		limits('demo-1', NO_HOOK, factsAt(updatedAt));
	const idle = NOW - 60_000;
	for (let refresh = 0; refresh < 3; refresh++) {
		expect(await read(idle)).toBeNull();
		pass(10_000);
	}

	expect(captures()).toBe(1);
	await read(NOW + 30_000);
	expect(captures()).toBe(2);
});

test('a limit drawn after the agent reported idle is found, and followed until it is gone', async () => {
	const {limits, captures, show, pass} = await rail();
	const read = async () => limits('demo-1', NO_HOOK, factsAt(NOW));
	expect(await read()).toBeNull();
	show(LIMIT);
	pass(10_000);
	const limit = await read();
	expect(limit?.resetAt).toEqual(new Date(2026, 11, 28, 16, 28));
	show(READY);
	pass(10_000);
	expect(await read()).toBeNull();
	pass(10_000);
	expect(await read()).toBeNull();
	expect(captures()).toBe(3);
});

test('a look at a screen that fails or stalls keeps what the last one found', async () => {
	const {limits, show, failToShow, stall, pass} = await rail();
	const read = async () => limits('demo-1', NO_HOOK, factsAt(NOW));
	failToShow();
	pass(10_000);
	expect(await read()).toBeNull();
	show(LIMIT);
	pass(10_000);
	const limit = await read();
	expect(limit).not.toBeNull();
	for (const fail of [failToShow, stall]) {
		fail();
		pass(10_000);
		expect(await read()).toEqual(limit);
	}
});

test('what a slow look found is there for the next status', async () => {
	const {limits, show, stall, pass} = await rail();
	const read = async () => limits('demo-1', NO_HOOK, factsAt(NOW));
	const {promise, resolve} = Promise.withResolvers<string>();
	show(promise);
	expect(await read()).toBeNull();
	resolve(LIMIT);
	stall();
	pass(10_000);
	expect(await read()).not.toBeNull();
});

test("a limit ends at its reset, and its notice is not taken for the next day's", async () => {
	const {limits, show, pass} = await rail();
	const read = async () => limits('demo-1', NO_HOOK, factsAt(NOW));
	show(LIMIT);
	expect(await read()).not.toBeNull();
	pass(5 * 60 * 60_000);
	expect(await read()).toBeNull();
	const later = await rail();
	later.show(LIMIT);
	later.pass(11 * 60 * 60_000);
	expect(await later.limits('demo-1', NO_HOOK, factsAt(NOW))).toBeNull();
});

test('a limit only brigade knows stays while brigade fails', async () => {
	const until = Math.floor(NOW / 1000) + 3600;
	const brigade = claudeRoutes({
		state: 'limited',
		limit: {since: Math.floor(NOW / 1000), until},
	});
	const {limits, pass} = await rail({agent: 'claude', brigade});
	const read = async () =>
		limits(
			'demo-1',
			{...CLAUDE_LIMIT, errorMessage: 'Too many requests'},
			factsAt(NOW),
		);
	// A slow machine's brigade may answer after the wait; a later read has it.
	const limit = await untilValue(read, found => found !== null);
	expect(limit?.resetAt).toEqual(new Date(until * 1000));
	fakeBrigadeIn(brigade.bin, {body: 'exit 1'});
	pass(10_000);
	expect(await read()).toEqual(limit);
});

test("Claude's limit comes from its hook, without a look at its screen", async () => {
	const {limits, captures} = await rail({agent: 'claude'});
	const limit = await limits('demo-1', CLAUDE_LIMIT, factsAt(NOW));
	expect(limit?.resetAt).toEqual(new Date(2026, 11, 28, 15, 45));
	expect(captures()).toBe(0);
});

test('a brigade that hangs holds a status up for a moment only', async () => {
	const brigade = fakeBrigade({body: 'exec sleep 60'});
	const {limits} = await rail({agent: 'claude', brigade});
	const started = Date.now();
	const limit = await limits('demo-1', CLAUDE_LIMIT, factsAt(NOW));
	expect(limit?.resetAt).toEqual(new Date(2026, 11, 28, 15, 45));
	expect(Date.now() - started).toBeLessThan(3000);
});

test('room on the account says a rate limit was no usage limit', async () => {
	const brigade = claudeRoutes({state: 'free'});
	const {limits} = await rail({agent: 'claude', brigade});
	const limit = await untilValue(
		async () => limits('demo-1', CLAUDE_LIMIT, factsAt(NOW)),
		found => found === null,
	);
	expect(limit).toBeNull();
});

test('with brigade off nothing is read', async () => {
	const {limits, captures, show} = await rail({isOn: false});
	show(LIMIT);
	expect(await limits('demo-1', NO_HOOK, factsAt(NOW))).toBeNull();
	expect(await limits('demo-1', CLAUDE_LIMIT, factsAt(NOW))).toBeNull();
	expect(captures()).toBe(0);
});
