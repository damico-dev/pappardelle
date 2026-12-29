import {expect, test} from 'bun:test';
import {secondClaudeAccount} from '../../test/helpers/brigade-reports.ts';
import {rosterAgents, rosterConfig} from '../../test/helpers/roster.ts';
import {buildAgentResumeCommand} from '../agent-launch.ts';
import {
	getNamedAgentProfile,
	recordedAgentProfile,
	type PappardelleConfig,
} from '../config.ts';
import {startCommand} from './open.ts';

const PROFILES = `profiles: {}
agent_env: {SHARED: '1', OWN: shared}
agent_args: {codex: --yolo, claude: --chrome}
agent_profiles:
  opus-high: {command: claude, model: 'claude-opus-5-6[1m]', effort: high, env: {OWN: mine}}
  sol: {command: codex, args: '--search -m old -c model_reasoning_effort=low -c a=b', model: gpt-6.2-sol}
  neon-high: {command: agy, model: gemini-4-neon-high}
  ultra: {command: claude, model: opus, effort: ultra}
  wrapped: {command: claude-local, is_claude: true}
  bare: {command: claude}
  other-login: {command: claude, model: opus, env: {CLAUDE_CONFIG_DIR: /x}}
  scripted: {command: 'env A=1 claude', args: '--model opus'}
  aider: {command: aider}
`;

const line = (config: PappardelleConfig, name: string, key = 'STA-1') =>
	buildAgentResumeCommand(key, false, getNamedAgentProfile(config, name));

test('an agent profile launches as the roster agent its command and model stand for', async () => {
	const config = await rosterConfig(PROFILES);
	const name = (profile: string) => getNamedAgentProfile(config, profile).name;
	const start = (profile: string) =>
		startCommand(getNamedAgentProfile(config, profile));

	expect(name('opus-high')).toBe('opus:high');
	expect(start('opus-high')).toBe("'/bin/brigade' open opus --effort high --");
	// The suffix of agy's model id is an effort.
	expect(name('neon-high')).toBe('neon:high');
	// A wrapper named as an agent of the roster.
	expect(start('wrapped')).toBe("'/bin/brigade' open claude-local --");
	// An effort the agent doesn't take leaves its default.
	expect(name('ultra')).toBe('opus');
	for (const kept of ['bare', 'other-login', 'scripted', 'aider'])
		expect(getNamedAgentProfile(config, kept)).toMatchObject({name: kept});
	for (const kept of ['bare', 'other-login', 'scripted', 'aider'])
		expect(getNamedAgentProfile(config, kept).roster).toBeUndefined();
});

test('a translated profile keeps its own env and args, without the flags brigade passes itself', async () => {
	const config = await rosterConfig(PROFILES);
	expect(getNamedAgentProfile(config, 'opus-high').env).toStrictEqual({
		SHARED: '1',
		OWN: 'mine',
	});
	const sol = line(config, 'sol');
	expect(sol).toContain('--search -c a=b');
	expect(sol).not.toMatch(/ -m |model_reasoning_effort|--yolo/);
	// One with no args of its own takes the ones for its harness.
	expect(line(config, 'opus-high')).toContain('--chrome');
	expect(line(config, 'opus-high')).not.toMatch(/--model|claude-opus/);
});

test('args written over several lines, or with a flag inside a quoted value, still launch whole', async () => {
	const config = await rosterConfig(`profiles: {}
agent_args:
  codex: |
    --yolo
agent_profiles:
  quoted: {command: claude, model: opus, args: "--append-system-prompt 'say --model twice' --model=old --chrome"}
  wrapper: {command: sol, args: '-c model_reasoning_effort=low -c notes=model_reasoning_effort.md --yolo'}
`);
	expect(getNamedAgentProfile(config, 'sol').args).toBe('--yolo');
	expect(getNamedAgentProfile(config, 'quoted').args).toBe(
		"--append-system-prompt 'say --model twice' --chrome",
	);
	expect(getNamedAgentProfile(config, 'wrapper').args).toBe(
		'-c notes=model_reasoning_effort.md --yolo',
	);
});

test('a roster agent takes the shared env and the args of its harness', async () => {
	const config = await rosterConfig(PROFILES);
	const profile = getNamedAgentProfile(config, 'luna:low');
	expect(profile).toMatchObject({
		name: 'luna:low',
		command: 'codex',
		args: '--yolo',
		env: {SHARED: '1', OWN: 'shared'},
	});
	expect(startCommand(profile)).toBe(
		"'/bin/brigade' open luna --effort low --",
	);
});

test("a workspace profile's agent_env replaces the shared one, and the sous-chef's own is main's alone", async () => {
	const config = await rosterConfig(`agent_env: {A: '1'}
workspace_aware_agents: true
sous_chef: {enabled: true, agent_env: {CHEF: '1'}}
profiles:
  dev: {display_name: Dev, agent_env: {B: '2'}}
  plain: {display_name: Plain}
`);
	const env = (profile?: string, key?: string) =>
		getNamedAgentProfile(config, 'opus', {profile, key}).env;
	expect(env('dev')).toStrictEqual({B: '2'});
	expect(env('plain')).toStrictEqual({A: '1'});
	expect(env(undefined, 'main')).toStrictEqual({CHEF: '1'});
});

test('a space opened before brigade was on stays on its old profile', async () => {
	const config = await rosterConfig(PROFILES);
	expect(recordedAgentProfile(config, {name: 'opus-high'})).toMatchObject({
		name: 'opus-high',
		command: 'claude',
		model: 'claude-opus-5-6[1m]',
	});
	expect(
		recordedAgentProfile(config, {name: 'opus-high'})?.roster,
	).toBeUndefined();
});

test('a space on a roster agent goes on with the account and the settings it started with', async () => {
	const config = await rosterConfig(
		PROFILES,
		rosterAgents({}, {opus: [secondClaudeAccount]}),
	);
	const again = recordedAgentProfile(config, {
		name: 'opus:high',
		roster: {account: 'claude-2', from: 'opus-high', sharesAccount: false},
	})!;
	// The route of the profile's own login alone is the profile's.
	expect(startCommand(again)).toContain('open opus');
	expect(again.env).toMatchObject({OWN: 'mine'});

	const picked = recordedAgentProfile(config, {
		name: 'opus:high',
		roster: {account: 'claude-2', from: null, sharesAccount: false},
	})!;
	expect(startCommand(picked)).toBe(
		"'/bin/brigade' open opus --account claude-2 --effort high --",
	);
	expect(picked.env).toMatchObject({OWN: 'shared'});
});

test('with brigade off again, a space on a roster agent goes on with the profile it came from', async () => {
	const {roster: _roster, ...config} = await rosterConfig(PROFILES);
	const recorded = (from: string | null, sharesAccount = true) =>
		recordedAgentProfile(config, {
			name: 'opus:high',
			roster: {account: 'claude', from, sharesAccount},
		});
	expect(recorded('opus-high')?.name).toBe('opus-high');
	expect(recorded(null)).toBeUndefined();
	// Its conversation is on an account the profile can't reach.
	expect(recorded('opus-high', false)).toBeUndefined();
});
