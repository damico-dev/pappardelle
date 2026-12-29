import {expect, test} from 'bun:test';
import {BUILTIN_AGENTS} from './builtin-agents.ts';
import {
	getAgentProfile,
	getNamedAgentProfile,
	type PappardelleConfig,
} from './config.ts';
import {stringify} from 'yaml';
import {memoryConfigSource} from '../test/helpers/memory-config-source.ts';
import {readConfigOnce, requireConfig} from './config-repository.ts';
import {rosterAgents, rosterConfig} from '../test/helpers/roster.ts';
import {idowAgentLaunch} from './idow-launch.ts';

const configOf = async (project: string) =>
	requireConfig(await readConfigOnce(memoryConfigSource({project})));

const launchOf = (config: PappardelleConfig, profile?: string) =>
	idowAgentLaunch(getAgentProfile(config, undefined, profile), {rules: false});

const CONFIG = `version: 1
claude:
  model: "claude-opus-5[1m]"
  effort: xhigh
  extra_args: [--no-chrome]
agent_profiles:
  codex:
    command: /opt/bin/codex
    args: --yolo
    model: gpt-5.5
    effort: high
  bare-codex:
    command: codex
  opus:
    command: claude
    model: opus
  aider:
    command: aider
    model: "it's [1m]"
    model_args: --model={model}
    effort: hard
    effort_args: --reasoning {effort} --effort={effort}
profiles:
  default-claude:
    display_name: Default claude
  claude-profile:
    display_name: Claude profile
    claude:
      model: sonnet
  codex:
    display_name: Codex
    agent_profile: codex
  bare-codex:
    display_name: Bare codex
    agent_profile: bare-codex
  opus:
    display_name: Opus
    agent_profile: opus
  aider:
    display_name: Aider
    agent_profile: aider
  qa:
    display_name: QA
    claude:
      extra_args: [--tools, "Bash,Read", "it's"]
  cleared:
    display_name: Cleared
    claude:
      extra_args: []
`;

for (const [profile, expected] of [
	['default-claude', "--model 'claude-opus-5[1m]' --effort xhigh --no-chrome"],
	['claude-profile', '--model sonnet --effort xhigh --no-chrome'],
	['codex', '-m gpt-5.5 -c model_reasoning_effort=high'],
	['bare-codex', ''],
	['opus', '--model opus --effort xhigh --no-chrome'],
	['aider', "--model='it'\\''s [1m]' --reasoning hard --effort=hard"],
	[
		'qa',
		"--model 'claude-opus-5[1m]' --effort xhigh --tools 'Bash,Read' 'it'\\''s'",
	],
	['cleared', "--model 'claude-opus-5[1m]' --effort xhigh"],
] as const) {
	test(`the ${profile} profile launches with its own flags`, async () => {
		expect(launchOf(await configOf(CONFIG), profile).agent_launch_flags).toBe(
			expected,
		);
	});
}

type AgentDefaultsCase = {
	definition: Record<string, unknown>;
	launchFlags: string;
	resumeArgs: string;
	promptArgs: string;
	skillPrefix: string;
};

const AGENT_DEFAULTS_CASES: Record<string, AgentDefaultsCase> = {
	...Object.fromEntries(
		Object.entries(BUILTIN_AGENTS).map(([name, builtin]) => [
			`${name}-minimal`,
			{
				definition: {
					command: name,
					...(builtin.model_args && {model: 'm1'}),
					...(builtin.effort_args && {effort: 'e1'}),
					...(builtin.mode_args && {mode: 'plan'}),
				},
				launchFlags: [
					builtin.model_args?.replace('{model}', 'm1'),
					builtin.effort_args?.replace('{effort}', 'e1'),
					builtin.mode_args?.replace('{mode}', 'plan'),
				]
					.filter(Boolean)
					.join(' '),
				resumeArgs: builtin.resume_args ?? '',
				promptArgs: builtin.prompt_args ?? '',
				skillPrefix: builtin.skill_prefix ?? '/',
			},
		]),
	),
	overridden: {
		definition: {
			command: '/usr/local/bin/agy',
			model: 'm1',
			model_args: '-M {model}',
			prompt_args: '--prompt {prompt}',
			resume_args: '',
			skill_prefix: '!',
		},
		launchFlags: '-M m1',
		resumeArgs: '',
		promptArgs: '--prompt {prompt}',
		skillPrefix: '!',
	},
	'claude-opted-out': {
		definition: {command: 'claude', is_claude: false},
		launchFlags: '',
		resumeArgs: '',
		promptArgs: '',
		skillPrefix: '/',
	},
	'claude-wrapper': {
		definition: {command: 'claude-local', is_claude: true, model: 'm1'},
		launchFlags: '--model m1',
		resumeArgs: '--resume {session_id}',
		promptArgs: '',
		skillPrefix: '/',
	},
	unknown: {
		definition: {command: 'aider'},
		launchFlags: '',
		resumeArgs: '',
		promptArgs: '',
		skillPrefix: '/',
	},
};

for (const [name, expected] of Object.entries(AGENT_DEFAULTS_CASES)) {
	test(`built-in agent defaults: ${name}`, async () => {
		const launch = launchOf(
			await configOf(
				stringify({
					version: 1,
					agent_profiles: {[name]: expected.definition},
					agent_profile: name,
					profiles: {},
				}),
			),
		);
		expect({
			launchFlags: launch.agent_launch_flags,
			resumeArgs: launch.agent_resume_args,
			promptArgs: launch.agent_prompt_args,
			skillPrefix: launch.agent_skill_prefix,
		}).toStrictEqual({
			launchFlags: expected.launchFlags,
			resumeArgs: expected.resumeArgs,
			promptArgs: expected.promptArgs,
			skillPrefix: expected.skillPrefix,
		});
	});
}

test('rules flags come with workspace-aware agents only', async () => {
	const profile = getAgentProfile(
		await configOf(
			'version: 1\nagent_profiles: {pi: {command: pi}}\nagent_profile: pi\nprofiles: {}\n',
		),
	);
	const flags = (rules: boolean) =>
		idowAgentLaunch(profile, {rules}).agent_launch_flags;
	expect(flags(false)).toBe('');
	expect(flags(true)).toStartWith('--append-system-prompt ');
});

test('an agent brigade starts is named by its harness, and its own account keeps off the shared daemon', async () => {
	const config = await rosterConfig(
		'profiles: {}',
		rosterAgents({
			luna: {account: 'codex-2', source: 'user'},
		}),
	);
	const launch = (name: string) =>
		idowAgentLaunch(getNamedAgentProfile(config, name), {rules: false});
	expect(launch('sol:high')).toMatchObject({
		agent_profile: 'sol:high',
		agent_start: "'/bin/brigade' open sol --effort high --",
		agent_command: 'codex',
		agent_launch_flags: '',
		by_brigade: true,
		other_login: false,
	});
	expect(launch('luna')).toMatchObject({by_brigade: true, other_login: true});
});

test("a block scalar's trailing newline doesn't end the launch line", async () => {
	const launch = launchOf(
		await configOf(
			'version: 1\nagent_profile: codex\nagent_profiles:\n  codex:\n    command: codex\n    args: |\n      --yolo\n    model: >\n      m1\nprofiles: {}\n',
		),
	);
	expect(launch.agent_args).toBe('--yolo');
	expect(launch.agent_launch_flags).toBe('-m m1');
});
