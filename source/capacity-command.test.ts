import {expect, test} from 'bun:test';
import {
	agentsReport,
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
  codex-sol: {command: codex, model: gpt-6.2-sol, effort: high}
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
					roster: {kind: given.project ? 'off' : 'none'},
				}),
			),
		brigade: snapshot => openBrigade(snapshot, process.env),
		now: () => (READ_AT + 600) * 1000,
		out: text => out.push(text),
		err: text => err.push(text),
	});
	return {code, out: out.join('\n'), err: err.join('\n'), calls: fake.calls()};
}

const LIMITED = agentsReport({
	sol: {
		state: 'limited',
		limit: {since: READ_AT, message: 'quota reached', until: WEEK_RESET},
	},
});

test('--json gives each agent and profile its room, with times in ISO and the age of the reading', async () => {
	const {code, out} = await capacity(['--json'], {
		brigade: fakeBrigade({agents: LIMITED}),
	});
	expect(code).toBe(0);
	const report = JSON.parse(out) as {agents: unknown[]; profiles: unknown[]};
	expect(report).toMatchObject({brigade: 'read', refreshFailures: []});
	const reading = {
		account: 'codex',
		room: {kind: 'limited', until: new Date(WEEK_RESET * 1000).toISOString()},
		quotasReadAt: new Date(READ_AT * 1000).toISOString(),
		quotasAgeMinutes: 10,
	};
	expect(
		(report.agents as Array<{agent: string}>).find(
			({agent}) => agent === 'sol',
		),
	).toMatchObject({
		agent: 'sol',
		routes: [{...reading, efforts: ['low', 'medium', 'high']}],
	});
	expect(report.profiles[1]).toMatchObject({
		...reading,
		profile: 'codex-sol',
		agent: 'sol',
		effort: 'high',
	});
});

test('the text names each window, then the room of each agent and profile', async () => {
	const {out} = await capacity([], {
		brigade: fakeBrigade({agents: LIMITED}),
	});
	const lines = out.split('\n');
	expect(lines).toContain('claude, read 10 min ago');
	expect(out).toContain('Current week (all models) 7d: 50% used, resets ');
	expect(lines).toContain(
		'  opus          standard  opus on claude        free',
	);
	expect(lines).toContain('  claude     opus      on claude  free');
	expect(out).toMatch(
		/^ {2}codex-sol {2}sol:high {2}on codex {3}limited until \w+ \w+ \d+ \d\d:\d\d$/m,
	);
});

test('with the switch off every profile is unknown and brigade is not started', async () => {
	const {code, out, calls} = await capacity(['--refresh'], {
		project: CONFIG.replace('true', 'false'),
	});
	expect(code).toBe(0);
	expect(out).toMatch(/codex-sol .*unknown: brigade is off$/m);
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
