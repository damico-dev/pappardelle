// What Pappardelle reads from brigade: what each account has left, and the runs
// going. Times are epoch milliseconds.

/** `Reading` is what brigade's files held when it was asked; how old the quotas in it are is each account's `quotasReadAt`. */
export type BrigadeOutcome<Reading> =
	/** `brigade.enabled` is off, and nothing was started. */
	| {kind: 'off'}
	| {kind: 'not-installed'}
	/** It failed, timed out or printed something else than expected. */
	| {kind: 'unreadable'; reason: string}
	| {kind: 'read'; reading: Reading};

export type Brigade = {
	/**
	 * Reads brigade's own files. `refresh` first has brigade ask every
	 * harness for its quotas, which takes seconds, or a minute when one hangs.
	 */
	capacity(options?: {
		refresh?: boolean;
	}): Promise<BrigadeOutcome<CapacityReading>>;
	activeRuns(): Promise<BrigadeOutcome<BrigadeRun[]>>;
};

export type CapacityReading = {
	accounts: BrigadeAccount[];
	agents: BrigadeAgent[];
	/** What a refresh couldn't read; the account is then as last read. */
	refreshFailures: Array<{account: string; message: string}>;
};

export type BrigadeAccount = {
	name: string;
	/** The usage windows its harness reported. brigade leaves out one that has reset since. */
	quotas: Quota[];
	/** Null when they were never read. */
	quotasReadAt: number | null;
	/** The limits in effect, on the account or on one of its models. */
	limits: Limit[];
	/** Each of its models is held by a limit of its own, not the account's. */
	everyModelLimited: boolean;
	/** The models its own server has loaded, for an account on a local one. */
	serving: string[];
	running: number;
	waiting: number;
	/** How many runs brigade starts on it at once; null for no limit. */
	maxRuns: number | null;
};

export type Quota = {
	/** The harness's name for the window, model group or limit. */
	name: string;
	/** Null when neither the window nor its name says. */
	windowMinutes: number | null;
	/** The share used, from 0 to 1. */
	used: number;
	resetsAt: number | null;
	/** The models it covers; null for every model on the account. */
	models: string[] | null;
};

export type Limit = {
	/** The model it is on; null for the whole account. */
	model: string | null;
	cause:
		| {kind: 'message'; text: string}
		| {kind: 'quota'; name: string; windowMinutes: number | null};
	lifts:
		| {kind: 'at'; at: number}
		/** The harness gave no reset time: when brigade lets one run try again. */
		| {kind: 'retry'; at: number}
		/** The run trying it now. */
		| {kind: 'probe'; run: string};
};

export type BrigadeAgent = {
	name: string;
	bestFor: string | null;
	/** Whether a run on it would start now. */
	free: boolean;
	routes: BrigadeRoute[];
};

/** An account an agent runs on, with the harness and model it runs there. */
export type BrigadeRoute = {
	account: string;
	/** A built-in harness's command: `claude`, `codex` or `agy`. */
	harness: string;
	model: string;
	/** Whether the account is one of brigade's own, not one the user's roster adds. */
	builtIn: boolean;
};

export type BrigadeRun = {
	id: string;
	agent: string;
	account: string;
	state: 'waiting' | 'running';
	startedAt: number;
	/** Where it runs: brigade's own worktree for a run started with `--worktree`. */
	cwd: string;
	/** The directory it was asked to start in; null when brigade is too old to say. */
	startedIn: string | null;
};
