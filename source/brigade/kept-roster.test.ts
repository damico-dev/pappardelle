import {writeFileSync} from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {
	fakeBrigade,
	type FakeBrigade,
} from '../../test/helpers/fake-brigade.ts';
import {tempDir} from '../../test/helpers/temp-dir.ts';
import {brigadeCli} from './cli.ts';
import {readKeptRoster, readRoster, rosterPath} from './kept-roster.ts';

const read = async (brigade: FakeBrigade, file: string) =>
	readRoster(
		brigadeCli(brigade.path, {PATH: process.env['PATH']}, {readTimeoutMs: 500}),
		file,
	);

test('a read that fails or takes too long leaves the last roster', async () => {
	const file = rosterPath(tempDir('roster-'));
	expect(await readKeptRoster(file)).toStrictEqual({kind: 'none'});
	await read(fakeBrigade(), file);
	const kept = await readKeptRoster(file);
	expect(kept).toMatchObject({
		kind: 'kept',
		agents: expect.arrayContaining([
			expect.objectContaining({name: 'haiku', agentClass: 'fast'}),
			expect.objectContaining({name: 'claude-local', agentClass: null}),
		]),
	});
	for (const body of ['exit 1', 'exec sleep 30', 'echo "{}"'])
		expect(await read(fakeBrigade({body}), file), body).toMatchObject({
			outcome: {kind: 'unreadable'},
		});
	expect(await readKeptRoster(file)).toStrictEqual(kept);
});

test("a brigade without open is kept as one Pappardelle can't launch with", async () => {
	const file = rosterPath(tempDir('roster-'));
	const {bin} = fakeBrigade();
	await read(
		fakeBrigade({
			body: `[ "$1" != open ] || exit 2; cat "${bin}/brigade-$1.json"`,
		}),
		file,
	);
	expect(await readKeptRoster(file)).toStrictEqual({kind: 'no-open'});
});

test('a kept roster that is not one reads as none', async () => {
	const file = path.join(tempDir('roster-'), 'roster.json');
	for (const text of ['', '{', '{"open":true,"agents":[{"name":"opus"}]}']) {
		writeFileSync(file, text);
		expect(await readKeptRoster(file)).toStrictEqual({kind: 'none'});
	}
});
