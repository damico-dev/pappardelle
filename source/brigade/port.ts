// What Pappardelle reads from brigade: what each account has left, and the runs
// going. Times are epoch milliseconds.

import type {AgentClass} from './agent-class.ts';

/** `Reading` is what brigade's files held when it was asked; how old the quotas in it are is each account's `quotasReadAt`. */
export type BrigadeOutcome<Reading> =
	/** `brigade.enabled` is off, and nothing was started. */
	| {kind: 'off'}
	| {kind: 'not-installed'}
	/** It failed, timed out or printed something else than expected. */
	| {kind: 'unreadable'; reason: string; timedOut?: boolean}
	| {kind: 'read'; reading: Reading};

export type Brigade = {
	/**
	 * Reads brigade's own files. `refresh` first has brigade ask every
	 * harness for its quotas, which takes seconds, or a minute when one hangs.
	 */
	capacity(options?: {
		refresh?: boolean;
	}): Promise<BrigadeOutcome<CapacityReading>>;
	/** `capacity` without the agents, for one process less. */
	accounts(options?: {
		refresh?: boolean;
		signal?: AbortSignal;
	}): Promise<BrigadeOutcome<AccountsReading>>;
	activeRuns(options?: {
		signal?: AbortSignal;
	}): Promise<BrigadeOutcome<BrigadeRun[]>>;
	/** Whether this brigade can start a session of an agent in a terminal; `unknown` when it couldn't be asked. */
	canOpen(): Promise<CanOpen>;
};

export type CanOpen = 'yes' | 'no' | 'unknown';

export type AccountsReading = {
	accounts: BrigadeAccount[];
	/** What a refresh couldn't read; the account is then as last read. */
	refreshFailures: RefreshFailure[];
};

export type RefreshFailure = {account: string; message: string};

export type CapacityReading = AccountsReading & {agents: BrigadeAgent[]};

export type BrigadeAccount = {
	name: string;
	/** The usage windows its harness reported. brigade leaves out one that has reset since. */
	quotas: Quota[];
	/** Null when they were never read. */
	quotasReadAt: number | null;
	/** The limits in effect, on the account or on one of its models. */
	limits: Limit[];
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
		| {kind: 'probe'; run: string}
		/** brigade gave an end this build doesn't know. */
		| {kind: 'unknown'};
};

export type BrigadeAgent = {
	name: string;
	/** Null when its roster entry gives none, or brigade is too old to say. */
	agentClass: AgentClass | null;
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
	/** The effort it runs at unless told otherwise; null for the harness's default. */
	effort: string | null;
	/** The efforts it takes. */
	efforts: string[];
	/** Whether the account is one of brigade's own, not one the user's roster adds. */
	builtIn: boolean;
	state: RouteState;
	/** The account's usage windows that cover the model. */
	quotas: Quota[];
	/** Null also when none of its windows is current. */
	quotasReadAt: number | null;
	/** The models the account's own server has loaded. */
	serving: string[];
};

/** Whether brigade would start a run on the route now. */
export type RouteState =
	| {kind: 'free'}
	/** The account runs as many of brigade's runs as it takes. No limit holds it. */
	| {kind: 'full'}
	/** Of several limits, the one that lifts last. */
	| {kind: 'held'; limit: Limit}
	/** The roster reads a variable that isn't set, so nothing can start on it. */
	| {kind: 'unset-var'; variable: string}
	/** One this build doesn't know. */
	| {kind: 'unknown'};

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
