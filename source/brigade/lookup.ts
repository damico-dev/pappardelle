// Whether brigade is installed, looked up with the config files since
// `brigade.enabled` needs it.

import {constants} from 'node:fs';
import {access, stat} from 'node:fs/promises';
import {homedir} from 'node:os';
import path from 'node:path';

export type BrigadeLookup =
	| {kind: 'installed'; path: string}
	| {kind: 'missing'}
	/** Not looked for, as `brigade.enabled` is off, or this process's PATH can't tell. */
	| {kind: 'unknown'};

type LookupEnv = Readonly<Record<string, string | undefined>>;

const pathDirs = (env: LookupEnv): string[] =>
	(env['PATH'] ?? '').split(path.delimiter).filter(dir => path.isAbsolute(dir));

/**
 * Where brigade may be: on this process's PATH, then where its install steps
 * put it. A process a daemon or a timer started has a PATH without the user's
 * own directories.
 */
export function brigadeCandidates(env: LookupEnv): string[] {
	// Empty or relative counts as unset, as the XDG spec has it.
	const given = (name: string) => {
		const dir = env[name];
		return dir !== undefined && path.isAbsolute(dir) ? dir : undefined;
	};

	const home = given('HOME') ?? homedir();
	const miseData =
		given('MISE_DATA_DIR') ??
		path.join(
			given('XDG_DATA_HOME') ?? path.join(home, '.local/share'),
			'mise',
		);
	return [
		...new Set([
			...pathDirs(env),
			path.join(miseData, 'shims'),
			path.join(home, '.cargo/bin'),
			path.join(home, '.local/bin'),
			'/opt/homebrew/bin',
			'/usr/local/bin',
		]),
	].map(dir => path.join(dir, 'brigade'));
}

async function isExecutable(file: string): Promise<boolean> {
	try {
		await access(file, constants.X_OK);
		const info = await stat(file);
		return info.isFile();
	} catch {
		return false;
	}
}

async function firstExecutable(
	files: readonly string[],
): Promise<string | undefined> {
	const found = await Promise.all(files.map(async file => isExecutable(file)));
	return files.find((_, index) => found[index]);
}

/**
 * `missing` needs a PATH that finds `pappardelle`, which is then the user's:
 * a bare one that finds neither says nothing about brigade, and calling a good
 * config invalid would stop everything the process was started for.
 */
export async function lookUpBrigade(
	env: LookupEnv = process.env,
): Promise<BrigadeLookup> {
	const found = await firstExecutable(brigadeCandidates(env));
	if (found !== undefined) return {kind: 'installed', path: found};
	const own = await firstExecutable(
		pathDirs(env).map(dir => path.join(dir, 'pappardelle')),
	);
	return own === undefined ? {kind: 'unknown'} : {kind: 'missing'};
}
