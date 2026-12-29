// What brigade's accounts have left and its runs, kept current for a running
// TUI. The TUIs that are open share one refresh at a time: it runs under the
// lock of a stamp file, which holds when the last one ended.

import {mkdir, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {getDefaultHomeConfigDir} from '../config.ts';
import type {ConfigRepository} from '../config-repository.ts';
import {isDeepStrictEqual} from '../deep-equal.ts';
import {errorMessage} from '../error-message.ts';
import {describeLockNotTaken, withFileLock} from '../file-lock.ts';
import {createLogger} from '../logger.ts';
import {openBrigade} from './cli.ts';
import {
	FEED_READ_EVERY_MS,
	FEED_REFRESH_EVERY_MS,
	FEED_RUNS_EVERY_MS,
	REFRESH_TIMEOUT_MS,
} from './limits.ts';
import type {BrigadeLookup} from './lookup.ts';
import type {
	AccountsReading,
	BrigadeAccount,
	BrigadeOutcome,
	BrigadeRun,
	RefreshFailure,
} from './port.ts';

const log = createLogger('brigade');

/** A run, and the key of the open space it was started in. */
export type PlacedRun = BrigadeRun & {space: string | null};

/** What of brigade could not be read, and why. */
type Problems = Partial<Record<'accounts' | 'refresh' | 'runs', string>>;

export type Capacity =
	/** `brigade.enabled` is off. */
	| {kind: 'off'}
	| {
			kind: 'on';
			/** As last read; null until a read did well. */
			accounts: BrigadeAccount[] | null;
			/** The accounts the last refresh could not read, until they are read again. */
			refreshFailures: RefreshFailure[];
			refreshing: boolean;
			/** Null while nothing follows them, and until they are read. */
			runs: PlacedRun[] | null;
			problems: Problems;
	  };

export type CapacityFeed = {
	current(): Capacity;
	now(): number;
	/** Also called when a read changed nothing, since what is drawn depends on the time too. */
	subscribe(listener: () => void): () => void;
	/** Reads the runs too, until the returned function is called. */
	followRuns(): () => void;
	/** Has brigade ask every harness now, or waits for a refresh that is going. */
	refresh(): Promise<void>;
	/** Ends what is being read. */
	close(): void;
};

export type Clock = {
	now(): number;
	/** Calls `run` every `ms` until the returned function is called. */
	repeat(ms: number, run: () => void): () => void;
};

const systemClock: Clock = {
	now: () => Date.now(),
	repeat(ms, run) {
		const timer = setInterval(run, ms);
		// A TUI that fails to start ends once nothing else holds it.
		timer.unref();
		return () => {
			clearInterval(timer);
		};
	},
};

const OFF: Capacity = {kind: 'off'};

const NOTHING_READ: Extract<Capacity, {kind: 'on'}> = {
	kind: 'on',
	accounts: null,
	refreshFailures: [],
	refreshing: false,
	runs: null,
	problems: {},
};

/** One stretch of brigade being on. Ended, nothing it still waits for is taken. */
type Session = {
	abort: AbortController;
	stopReading: () => void;
	reading?: Promise<void>;
	refreshing?: Promise<void>;
	readingRuns: boolean;
};

export const refreshStampPath = (homeConfigDir: string): string =>
	path.join(homeConfigDir, 'brigade-refresh');

export function openCapacityFeed(
	config: Pick<ConfigRepository, 'current' | 'observe'>,
	{
		stampFile = refreshStampPath(getDefaultHomeConfigDir()),
		env = process.env,
		spaceAt = async () => null,
		clock = systemClock,
	}: {
		stampFile?: string;
		env?: NodeJS.ProcessEnv;
		/** The key of the open space whose worktree holds a directory. */
		spaceAt?: (directory: string) => Promise<string | null>;
		clock?: Clock;
	} = {},
): CapacityFeed {
	const listeners = new Set<() => void>();
	let capacity: Capacity = OFF;
	let session: Session | undefined;
	let runsFollowers = 0;
	/** Where brigade was found when the config was last read. */
	let followed: BrigadeLookup | undefined;

	// What fails is said by the feed, once, and not at every read.
	const brigade = () =>
		openBrigade(config.current(), env, {
			onUnreadable() {},
		});

	const notify = () => {
		for (const listener of listeners) listener();
	};

	const update = (change: Partial<Extract<Capacity, {kind: 'on'}>>) => {
		if (capacity.kind === 'off') return;
		capacity = {...capacity, ...change};
		notify();
	};

	const setProblem = (of: keyof Problems, reason: string | undefined) => {
		if (capacity.kind === 'off' || capacity.problems[of] === reason) return;
		// The rail and the capacity view show it, so it is no error to list.
		if (reason !== undefined) log.info(reason);
		const {[of]: _, ...others} = capacity.problems;
		update({
			problems: reason === undefined ? others : {...others, [of]: reason},
		});
	};

	/** The reading, or undefined with the problem noted. */
	const taken = <Reading>(
		of: keyof Problems,
		outcome: BrigadeOutcome<Reading>,
	): Reading | undefined => {
		switch (outcome.kind) {
			case 'read': {
				setProblem(of, undefined);
				return outcome.reading;
			}

			case 'unreadable': {
				setProblem(of, outcome.reason);
				return undefined;
			}

			case 'not-installed': {
				setProblem(of, "brigade isn't installed");
				return undefined;
			}

			case 'off': {
				return undefined;
			}
		}
	};

	const readAccounts = async (signal: AbortSignal) => {
		const outcome = await brigade().accounts({signal});
		if (signal.aborted || capacity.kind === 'off') return;
		const read = taken('accounts', outcome);
		if (!read) return;
		const {accounts: before} = capacity;
		const isReadAgain = (account: string) =>
			readAtOf(read.accounts, account) !== readAtOf(before, account);
		if (read.accounts.some(({name}) => isReadAgain(name)))
			setProblem('refresh', undefined);
		update({
			accounts: read.accounts,
			refreshFailures: capacity.refreshFailures.filter(
				({account}) => !isReadAgain(account),
			),
		});
	};

	/** Reads once at a time. */
	const read = async (from: Session) => {
		from.reading ??= readAccounts(from.abort.signal).finally(() => {
			from.reading = undefined;
		});
		return from.reading;
	};

	/** Asks the harnesses, unless another TUI did since `since`. */
	const refreshUnderLock = async (
		from: Session,
		{since, waitMs}: {since: number; waitMs: number},
	): Promise<void> => {
		const {signal} = from.abort;
		const locked = await withFileLock(
			stampFile,
			async (): Promise<BrigadeOutcome<AccountsReading> | undefined> => {
				const last = await readStamp(stampFile);
				// A stamp from the future is of a clock that was set back since.
				if (signal.aborted || (last >= since && last <= clock.now()))
					return undefined;
				update({refreshing: true});
				const outcome = await brigade().accounts({refresh: true, signal});
				// One that was cut short leaves the next TUI free to refresh.
				if (!signal.aborted) await writeStamp(stampFile, clock.now());
				return outcome;
			},
			{timeoutMs: waitMs, signal},
		);
		if (signal.aborted) return;
		if (locked.kind !== 'acquired') {
			// Without a wait, a lock that is held is another TUI's refresh.
			if (locked.kind === 'failed' || waitMs > 0)
				setProblem('refresh', describeLockNotTaken(locked));
			return;
		}

		if (!locked.value) {
			// The timer has just read what there is.
			if (waitMs > 0) await read(from);
			return;
		}

		const refreshed = taken('refresh', locked.value);
		if (!refreshed) return;
		setProblem('accounts', undefined);
		update(refreshed);
	};

	const startRefresh = async (
		from: Session,
		wait: {since: number; waitMs: number},
	) => {
		from.refreshing ??= refreshUnderLock(from, wait)
			.catch((error: unknown) => {
				if (from === session) setProblem('refresh', errorMessage(error));
			})
			.finally(() => {
				from.refreshing = undefined;
				if (from === session) update({refreshing: false});
			});
		return from.refreshing;
	};

	const isDue = (): boolean => {
		if (capacity.kind === 'off' || !capacity.accounts) return false;
		if (capacity.problems.accounts !== undefined) return false;
		return (
			clock.now() - oldestReading(capacity.accounts) >= FEED_REFRESH_EVERY_MS
		);
	};

	const tick = async () => {
		const from = session;
		if (!from) return;
		// Ages move on, also while brigade doesn't answer.
		notify();
		if (from.reading || from.refreshing) return;
		await read(from);
		if (from === session && isDue())
			await startRefresh(from, {
				since: clock.now() - FEED_REFRESH_EVERY_MS,
				waitMs: 0,
			});
	};

	const readRuns = async () => {
		const from = session;
		if (!from || runsFollowers === 0 || from.readingRuns) return;
		from.readingRuns = true;
		try {
			const outcome = await brigade().activeRuns({signal: from.abort.signal});
			if (from !== session) return;
			const read = taken('runs', outcome);
			if (!read) return;
			const runs = await Promise.all(
				read.map(async run => ({
					...run,
					space: await spaceAt(run.startedIn ?? run.cwd),
				})),
			);
			if (from === session && runsFollowers > 0) update({runs});
		} finally {
			from.readingRuns = false;
		}
	};

	const end = () => {
		session?.abort.abort();
		session?.stopReading();
		session = undefined;
		capacity = OFF;
	};

	const follow = () => {
		const {roster, load, brigade: found} = config.current();
		if (session && !isDeepStrictEqual(found, followed)) void tick();
		followed = found;
		// A file being edited may not say whether brigade is on.
		if (session && load.kind === 'invalid') return;
		const isOn = roster.kind !== 'off';
		if (isOn === (session !== undefined)) return;
		if (isOn) {
			session = {
				abort: new AbortController(),
				stopReading: clock.repeat(FEED_READ_EVERY_MS, () => {
					void tick();
				}),
				readingRuns: false,
			};
			capacity = NOTHING_READ;
			void tick();
			void readRuns();
		} else {
			end();
			notify();
		}
	};

	const stopFollowing = config.observe(follow);
	follow();

	return {
		current: () => capacity,
		now: () => clock.now(),
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		followRuns() {
			runsFollowers++;
			void readRuns();
			const stopReading = clock.repeat(FEED_RUNS_EVERY_MS, () => {
				void readRuns();
			});
			return () => {
				stopReading();
				runsFollowers--;
				if (runsFollowers === 0) update({runs: null});
			};
		},
		async refresh() {
			const from = session;
			if (!from) return;
			const since = clock.now();
			update({refreshing: true});
			// Else it could put what was there before the refresh back.
			await from.reading;
			// Another TUI may be at a refresh, which takes this long at most.
			await startRefresh(from, {since, waitMs: REFRESH_TIMEOUT_MS});
		},
		close() {
			end();
			stopFollowing();
		},
	};
}

const readAtOf = (accounts: readonly BrigadeAccount[] | null, name: string) =>
	accounts?.find(account => account.name === name)?.quotasReadAt;

/** When the quotas read longest ago were read; 0 when none were. */
function oldestReading(accounts: readonly BrigadeAccount[]): number {
	const readAt = accounts.flatMap(({quotasReadAt}) =>
		quotasReadAt === null ? [] : [quotasReadAt],
	);
	return readAt.length === 0 ? 0 : Math.min(...readAt);
}

/** When the last refresh ended; 0 when there was none, or the file can't be read. */
async function readStamp(file: string): Promise<number> {
	try {
		return Number(await Bun.file(file).text()) || 0;
	} catch {
		return 0;
	}
}

async function writeStamp(file: string, at: number): Promise<void> {
	await mkdir(path.dirname(file), {recursive: true});
	await writeFile(file, String(at));
}
