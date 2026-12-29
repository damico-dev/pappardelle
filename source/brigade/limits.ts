/** The share of a usage window from which its account is low. */
export const LOW_SHARE = 0.8;

export const READ_TIMEOUT_MS = 10_000;
/** brigade asks every harness at once and gives each 60 s. */
export const REFRESH_TIMEOUT_MS = 90_000;

/** A launch waits for no more than this, and starts on what it knows. */
export const LAUNCH_READ_TIMEOUT_MS = 3000;
export const LAUNCH_REFRESH_TIMEOUT_MS = 10_000;
/** The age from which quotas are read again before a launch chooses an account by them. */
export const STALE_AFTER_MS = 10 * 60_000;
