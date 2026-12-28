import {expect, test} from 'bun:test';
import {
	capacityReport,
	READ_AT,
	WEEK_RESET,
} from '../test/helpers/brigade-reports.ts';
import {fakeBrigade} from '../test/helpers/fake-brigade.ts';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {openBrigade} from './brigade/cli.ts';
import {runCapacityCommand} from './capacity-command.ts';
import {readConfigOnce} from './config-repository.ts';

const CONFIG = `version: 1
profiles: {}
brigade: {enabled: true}
agent_profiles:
  claude: {command: claude, model: claude-opus-5-6}
  codex-sol: {command: codex, model: gpt-6.2-sol, class: standard}
`;

async function capacity(
	args: string[],
	given: {project?: string; brigade?: ReturnType<typeof fakeBrigade>} = {},
) {
	const fake = given.brigade ?? fakeBrigade();
	const out: string[] = [];
	const err: string[] = [];
	const code = await runCapacityCommand(args, {
		snapshot: async () =>
			readConfigOnce(
				memoryConfigSource({
					project: given.project ?? CONFIG,
					brigade: {kind: 'installed', path: fake.path},
				}),
			),
		brigade: snapshot => openBrigade(snapshot, process.env),
		now: () => (READ_AT + 600) * 1000,
		out: text => out.push(text),
		err: text => err.push(text),
	});
	return {code, out: out.join('\n'), err: err.join('\n'), calls: fake.calls()};
}

const LIMITED = capacityReport({
	codex: {quotas: [{name: 'codex', used: 1, resets_at: WEEK_RESET}]},
});

test('--json gives each profile its room, with times in ISO and the age of the reading', async () => {
	const {code, out} = await capacity(['--json'], {
		brigade: fakeBrigade({capacity: LIMITED}),
	});
	expect(code).toBe(0);
	const report = JSON.parse(out) as {profiles: unknown[]};
	expect(report).toMatchObject({brigade: 'read', refreshFailures: []});
	expect(report.profiles[1]).toMatchObject({
		profile: 'codex-sol',
		agentClass: 'standard',
		account: 'codex',
		room: {kind: 'limited', until: new Date(WEEK_RESET * 1000).toISOString()},
		quotasReadAt: new Date(READ_AT * 1000).toISOString(),
		quotasAgeMinutes: 10,
	});
});

test('the text names each window and the room of each profile', async () => {
	const {out} = await capacity([], {
		brigade: fakeBrigade({capacity: LIMITED}),
	});
	const lines = out.split('\n');
	expect(lines).toContain('claude, read 10 min ago');
	expect(out).toContain('Current week (all models) 7d: 50% used, resets ');
	expect(lines).toContain('claude     free  (opus on claude)');
	expect(out).toMatch(
		/^codex-sol {2}limited until \w+ \w+ \d+ \d\d:\d\d {2}\(gpt-6\.2-sol on codex\)$/m,
	);
});

test('with the switch off every profile is unknown and brigade is not started', async () => {
	const {code, out, calls} = await capacity(['--refresh'], {
		project: CONFIG.replace('true', 'false'),
	});
	expect(code).toBe(0);
	expect(out).toContain('codex-sol  unknown: brigade is off');
	expect(calls).toStrictEqual([]);
});

test('a brigade that fails exits 1 with its reason, the profiles unknown', async () => {
	const {code, out, err} = await capacity(['--json'], {
		brigade: fakeBrigade({body: 'echo "bad roster" >&2; exit 1'}),
	});
	expect(code).toBe(1);
	expect(err).toContain('bad roster');
	expect(JSON.parse(out)).toMatchObject({
		brigade: 'unreadable',
		profiles: [{room: {why: 'unreadable'}}, {room: {why: 'unreadable'}}],
	});
});

test('an invalid config exits 3 and an unknown flag 2, before brigade is started', async () => {
	const invalid = await capacity([], {project: 'version: 1\n'});
	expect([invalid.code, invalid.calls]).toStrictEqual([3, []]);
	const usage = await capacity(['--fresh']);
	expect([usage.code, usage.calls]).toStrictEqual([2, []]);
});
