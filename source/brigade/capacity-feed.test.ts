import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {capacityReport, READ_AT} from '../../test/helpers/brigade-reports.ts';
import {
	fakeBrigade,
	fakeBrigadeIn,
	type FakeBrigade,
} from '../../test/helpers/fake-brigade.ts';
import {memoryConfigSource} from '../../test/helpers/memory-config-source.ts';
import {teardown} from '../../test/helpers/teardown.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {until, untilValue} from '../../test/helpers/wait.ts';
import {openConfig} from '../config-repository.ts';
import {isPidAlive} from '../file-lock.ts';
import {openCapacityFeed, type Capacity, type Clock} from './capacity-feed.ts';
import {
	FEED_READ_EVERY_MS,
	FEED_REFRESH_EVERY_MS,
	FEED_RUNS_EVERY_MS,
} from './limits.ts';

const MINUTE = 60_000;
const NOW = READ_AT * 1000 + MINUTE;

type ManualClock = Clock & {pass(ms: number): void; tick(): void};

function manualClock(): ManualClock {
	let now = NOW;
	const timers = new Set<{ms: number; run: () => void; next: number}>();
	return {
		now: () => now,
		repeat(ms, run) {
			const timer = {ms, run, next: now + ms};
			timers.add(timer);
			return () => {
				timers.delete(timer);
			};
		},
		/** Runs each timer that came due once, as one that was held up is. */
		pass(ms) {
			now += ms;
			for (const timer of timers) {
				if (timer.next > now) continue;
				timer.next = now + timer.ms;
				timer.run();
			}
		},
		/** Runs every timer, with the time as it is. */
		tick() {
			for (const {run} of timers) run();
		},
	};
}

/** Lets `ms` pass. The feed skips a tick while it is busy, so the timer goes on until `check` holds. */
async function passUntil(
	clocks: ManualClock[],
	ms: number,
	check: () => boolean,
) {
	for (const clock of clocks) clock.pass(ms);
	await until(() => {
		if (check()) return true;
		for (const clock of clocks) clock.tick();
		return false;
	});
}

const SWITCHED_OFF = {project: 'version: 1\nprofiles: {}'};
const ON = {project: `${SWITCHED_OFF.project}\nbrigade: {enabled: true}`};

const filesOf = (fake: FakeBrigade) => ({
	...ON,
	brigade: {kind: 'installed', path: fake.path} as const,
	roster: {kind: 'none'} as const,
});

async function openFeed(
	fake: FakeBrigade,
	{
		stampFile = path.join(tempDir('pappardelle-feed-'), 'brigade-refresh'),
		on = true,
		...options
	}: {
		stampFile?: string;
		on?: boolean;
		spaceAt?: (directory: string) => Promise<string | null>;
	} = {},
) {
	const source = memoryConfigSource(on ? filesOf(fake) : SWITCHED_OFF);
	const config = await openConfig(source);
	config.watch();
	const clock = manualClock();
	const feed = openCapacityFeed(config, {stampFile, clock, ...options});
	teardown(() => {
		feed.close();
	});
	return {feed, source, clock, stampFile};
}

const on = (capacity: Capacity) => {
	if (capacity.kind === 'off') throw new Error('The feed is off');
	return capacity;
};

const callsOf = (fake: FakeBrigade, args: string) =>
	fake.calls().filter(call => call.args === args).length;
const refreshes = (fake: FakeBrigade) =>
	callsOf(fake, 'capacity --refresh --json');
const reads = (fake: FakeBrigade) => callsOf(fake, 'capacity --json');

const untilRead = async ({feed}: Awaited<ReturnType<typeof openFeed>>) =>
	until(() => on(feed.current()).accounts !== null, {what: 'a reading'});

const reportReadAt = (seconds: number, used = 0.5) =>
	capacityReport({
		claude: {
			quotas_read_at: seconds,
			quotas: [{name: 'Current week (all models)', used}],
		},
		codex: {quotas_read_at: seconds},
		agy: {quotas_read_at: seconds},
	});

test('with the switch off nothing is started; turned on it reads, and turned off it forgets', async () => {
	const fake = fakeBrigade();
	const opened = await openFeed(fake, {on: false});
	const {feed, source, clock} = opened;
	clock.pass(FEED_READ_EVERY_MS);
	await feed.refresh();
	expect(feed.current()).toStrictEqual({kind: 'off'});
	expect(fake.calls()).toStrictEqual([]);

	source.set(filesOf(fake));
	await until(() => feed.current().kind === 'on');
	await untilRead(opened);

	source.set(SWITCHED_OFF);
	await until(() => feed.current().kind === 'off');
	const before = fake.calls().length;
	clock.pass(FEED_READ_EVERY_MS);
	await Bun.sleep(50);
	expect(fake.calls()).toHaveLength(before);
});

test('turned off and on during a read that hangs, it reads again at once', async () => {
	const fake = fakeBrigade({body: 'exec sleep 60'});
	const {feed, source} = await openFeed(fake);
	await until(() => reads(fake) === 1);
	source.set(SWITCHED_OFF);
	await until(() => feed.current().kind === 'off');
	fakeBrigadeIn(fake.bin);
	source.set(filesOf(fake));
	const capacity = await untilValue(
		() => feed.current(),
		capacity => capacity.kind === 'on' && capacity.accounts !== null,
	);
	expect(on(capacity).problems).toStrictEqual({});
});

test('a config file that is broken for a moment does not turn it off', async () => {
	const fake = fakeBrigade();
	const opened = await openFeed(fake);
	await untilRead(opened);
	opened.source.set({project: 'brigade: {'});
	await Bun.sleep(20);
	expect(on(opened.feed.current()).accounts).not.toBeNull();
});

test('a read that fails keeps the last reading and says why, until one does well', async () => {
	const fake = fakeBrigade();
	const opened = await openFeed(fake);
	const {feed, clock} = opened;
	await untilRead(opened);
	const {accounts} = on(feed.current());

	fakeBrigadeIn(fake.bin, {body: 'echo broken >&2; exit 1'});
	await passUntil(
		[clock],
		FEED_READ_EVERY_MS,
		() => on(feed.current()).problems.accounts !== undefined,
	);
	expect(on(feed.current())).toMatchObject({
		accounts,
		problems: {accounts: 'brigade capacity --json: broken'},
	});

	fakeBrigadeIn(fake.bin);
	await passUntil(
		[clock],
		FEED_READ_EVERY_MS,
		() => on(feed.current()).problems.accounts === undefined,
	);
});

test('a refresh that does well ends what an earlier read failed on', async () => {
	const fake = fakeBrigade({body: 'echo broken >&2; exit 1'});
	const {feed} = await openFeed(fake);
	await until(() => on(feed.current()).problems.accounts !== undefined);
	fakeBrigadeIn(fake.bin);
	await feed.refresh();
	expect(on(feed.current()).problems).toStrictEqual({});
});

test('quotas are refreshed once they are 10 minutes old, and an account that stays old is not asked again for another 10', async () => {
	const fake = fakeBrigade();
	const opened = await openFeed(fake);
	const {clock} = opened;
	await untilRead(opened);
	await passUntil([clock], FEED_READ_EVERY_MS, () => reads(fake) === 2);
	await Bun.sleep(50);
	expect(refreshes(fake)).toBe(0);

	await passUntil([clock], FEED_REFRESH_EVERY_MS, () => refreshes(fake) === 1);
	await until(() => !on(opened.feed.current()).refreshing);
	const before = reads(fake);
	await passUntil(
		[clock],
		FEED_REFRESH_EVERY_MS / 2,
		() => reads(fake) > before,
	);
	await Bun.sleep(50);
	expect(refreshes(fake)).toBe(1);

	await passUntil(
		[clock],
		FEED_REFRESH_EVERY_MS / 2 + 1,
		() => refreshes(fake) === 2,
	);
});

test('of several TUIs one refreshes', async () => {
	const fake = fakeBrigade({
		capacity: reportReadAt(READ_AT - 3600),
		body: `[ "$2" = --refresh ] && sleep 0.3
cat "$(dirname "$0")/brigade-$1.json"`,
	});
	const first = await openFeed(fake);
	const second = await openFeed(fake, {stampFile: first.stampFile});
	const feeds = [first, second];
	await Promise.all(feeds.map(async opened => untilRead(opened)));
	await until(() => refreshes(fake) === 1);
	await until(() => feeds.every(({feed}) => !on(feed.current()).refreshing));
	await passUntil(
		feeds.map(({clock}) => clock),
		FEED_READ_EVERY_MS,
		() => reads(fake) >= 4,
	);
	await Bun.sleep(100);
	expect(refreshes(fake)).toBe(1);
});

test('a refresh asked for waits for the one another TUI is at, and takes its reading', async () => {
	const fake = fakeBrigade({
		body: `dir=$(dirname "$0")
[ "$2" = --refresh ] && { sleep 0.4; cp "$dir/after.json" "$dir/brigade-capacity.json"; }
cat "$dir/brigade-$1.json"`,
	});
	fs.writeFileSync(
		path.join(fake.bin, 'after.json'),
		JSON.stringify(reportReadAt(READ_AT + 60, 0.9)),
	);
	const first = await openFeed(fake);
	const second = await openFeed(fake, {stampFile: first.stampFile});
	await Promise.all([untilRead(first), untilRead(second)]);
	const refreshed = first.feed.refresh();
	await until(() => refreshes(fake) === 1);
	const waited = second.feed.refresh();
	expect(on(second.feed.current()).refreshing).toBe(true);
	await Promise.all([refreshed, waited]);
	expect(refreshes(fake)).toBe(1);
	const {accounts, refreshing} = on(second.feed.current());
	expect(accounts![0]!.quotas[0]!.used).toBe(0.9);
	expect(refreshing).toBe(false);
});

test('a TUI killed during a refresh leaves the next one free to refresh', async () => {
	const fake = fakeBrigade({capacity: reportReadAt(READ_AT - 3600)});
	const stampFile = path.join(tempDir('pappardelle-feed-'), 'brigade-refresh');
	const holder = Bun.spawn(
		[
			process.execPath,
			'-e',
			`import {withFileLock} from '${path.resolve('source/file-lock.ts')}';
await withFileLock(process.argv[1], async () => { console.log('held'); await Bun.sleep(60_000); });`,
			stampFile,
		],
		{stdout: 'pipe'},
	);
	teardown(() => {
		holder.kill('SIGKILL');
	});
	await holder.stdout.getReader().read();

	const {clock} = await openFeed(fake, {stampFile});
	await until(() => reads(fake) === 1);
	await Bun.sleep(100);
	expect(refreshes(fake)).toBe(0);
	holder.kill('SIGKILL');
	await holder.exited;
	await untilValue(
		async () => {
			clock.pass(FEED_READ_EVERY_MS);
			await Bun.sleep(100);
			return refreshes(fake);
		},
		count => count === 1,
	);
});

test('a refresh that failed is said until the quotas are read again', async () => {
	const report = (at: number) => ({
		capacity: reportReadAt(at),
		body: `[ "$2" = --refresh ] && { echo 'no network' >&2; exit 1; }
cat "$(dirname "$0")/brigade-$1.json"`,
	});
	const fake = fakeBrigade(report(READ_AT - 3600));
	const opened = await openFeed(fake);
	const {feed, clock} = opened;
	const problem = () => on(feed.current()).problems.refresh;
	await until(() => problem() !== undefined);
	expect(problem()).toContain('no network');

	await passUntil([clock], FEED_READ_EVERY_MS, () => reads(fake) === 2);
	await Bun.sleep(50);
	expect(problem()).toContain('no network');
	expect(reads(fake)).toBe(2);

	// One account read again says a refresh went through, though another stays old.
	const {accounts, ...rest} = reportReadAt(READ_AT - 3600) as {
		accounts: Array<Record<string, unknown>>;
	};
	fakeBrigadeIn(fake.bin, {
		...report(READ_AT),
		capacity: {
			...rest,
			accounts: accounts.map(account =>
				account['account'] === 'codex'
					? {...account, quotas_read_at: READ_AT}
					: account,
			),
		},
	});
	await passUntil([clock], FEED_READ_EVERY_MS, () => problem() === undefined);
});

test('what a refresh could not read is kept until the account is read', async () => {
	const failure = {account: 'agy', what: 'usage', message: 'timed out'};
	const fake = fakeBrigade();
	const opened = await openFeed(fake);
	const {feed, clock} = opened;
	await untilRead(opened);
	fakeBrigadeIn(fake.bin, {
		capacity: {...capacityReport(), refresh_failures: [failure]},
	});
	await feed.refresh();
	fakeBrigadeIn(fake.bin);
	await passUntil([clock], FEED_READ_EVERY_MS, () => reads(fake) === 2);
	await Bun.sleep(50);
	expect(on(feed.current()).refreshFailures).toStrictEqual([
		{account: 'agy', message: 'timed out'},
	]);

	fakeBrigadeIn(fake.bin, {capacity: reportReadAt(READ_AT + 30)});
	await passUntil(
		[clock],
		FEED_READ_EVERY_MS,
		() => on(feed.current()).refreshFailures.length === 0,
	);
});

test('a brigade that hangs holds up one call, and is ended with the feed', async () => {
	const pidFile = path.join(tempDir('pappardelle-feed-'), 'pid');
	const fake = fakeBrigade({body: `echo $$ > "${pidFile}"; exec sleep 60`});
	const {feed, clock} = await openFeed(fake);
	await until(() => fs.existsSync(pidFile) && fs.statSync(pidFile).size > 0);
	let heard = 0;
	feed.subscribe(() => heard++);
	for (let tick = 0; tick < 3; tick++) clock.pass(FEED_READ_EVERY_MS);
	expect(heard).toBe(3);
	expect(fake.calls()).toHaveLength(1);
	const pid = Number(fs.readFileSync(pidFile, 'utf8'));
	expect(isPidAlive(pid)).toBe(true);
	feed.close();
	await until(() => !isPidAlive(pid), {what: 'brigade to end'});
});

test('the runs are read only while something follows them', async () => {
	const run = {
		id: 'sol-000001',
		agent: 'sol',
		account: 'codex',
		state: 'running',
		started_at: READ_AT,
		cwd: '/brigade/worktrees/sol-000001',
	};
	const fake = fakeBrigade({
		runs: [
			{...run, started_in: '/repo/demo-1'},
			{...run, id: 'sol-000002', cwd: '/repo/demo-1'},
			{...run, id: 'sol-000003'},
		],
	});
	const opened = await openFeed(fake, {
		spaceAt: async directory =>
			directory === '/repo/demo-1' ? 'demo-1' : null,
	});
	const {feed, clock} = opened;
	await untilRead(opened);
	clock.pass(FEED_RUNS_EVERY_MS);
	const stop = feed.followRuns();
	await until(() => on(feed.current()).runs !== null);
	expect(
		on(feed.current()).runs!.map(({id, space}) => [id, space]),
	).toStrictEqual([
		['sol-000001', 'demo-1'],
		['sol-000002', 'demo-1'],
		['sol-000003', null],
	]);
	expect(callsOf(fake, 'runs --json')).toBe(1);
	clock.pass(FEED_RUNS_EVERY_MS);
	await until(() => callsOf(fake, 'runs --json') === 2);
	stop();
	expect(on(feed.current()).runs).toBeNull();
	clock.pass(FEED_RUNS_EVERY_MS);
	await Bun.sleep(50);
	expect(callsOf(fake, 'runs --json')).toBe(2);
});
