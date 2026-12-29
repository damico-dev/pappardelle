// When a login is due to be refreshed. A run must not be what refreshes it: two
// processes that refresh at once can spend one refresh token twice, which may
// sign the user out. Only the time leaves this file, never the login.

import {Buffer} from 'node:buffer';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import {isRecord} from '../../source/is-record.ts';
import {loginDirectory} from './box.ts';

/** The logins that change when they are refreshed. */
export const REFRESHED = ['claude', 'codex'] as const;

type Refreshed = (typeof REFRESHED)[number];

const DAY_MS = 24 * 60 * 60_000;

const record = (value: unknown): Record<string, unknown> =>
	isRecord(value) ? value : {};

function parsed(text: string): Record<string, unknown> {
	try {
		return record(JSON.parse(text));
	} catch {
		// An error of the parser quotes the text.
		return {};
	}
}

/** The time a JWT expires. */
function expiryOf(token: unknown): number | null {
	if (typeof token !== 'string') return null;
	const claims = Buffer.from(token.split('.')[1] ?? '', 'base64url');
	const {exp} = parsed(claims.toString());
	return typeof exp === 'number' ? exp * 1000 : null;
}

/** When the CLI refreshes the login in `text`, or null when it doesn't say. */
export function dueOf(cli: Refreshed, text: string): Date | null {
	const login = parsed(text);
	switch (cli) {
		case 'claude': {
			const {expiresAt} = record(login['claudeAiOauth']);
			return typeof expiresAt === 'number' ? new Date(expiresAt) : null;
		}

		case 'codex': {
			// Codex 0.179 refreshes 5 minutes before the access token expires, and
			// 8 days after the last time only where it can't read that.
			const expiry = expiryOf(record(login['tokens'])['access_token']);
			if (expiry !== null) return new Date(expiry - 5 * 60_000);
			const last = Date.parse(String(login['last_refresh']));
			return Number.isNaN(last) ? null : new Date(last + 8 * DAY_MS);
		}
	}
}

export const loginDue = (cli: Refreshed, userHome: string): Date | null =>
	dueOf(
		cli,
		readFileSync(
			path.join(
				loginDirectory(cli, userHome),
				{claude: '.credentials.json', codex: 'auth.json'}[cli],
			),
			'utf8',
		),
	);
