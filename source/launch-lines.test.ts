// The launch lines of every kind of agent profile, from the TUI and from idow.
// A config that doesn't turn brigade on launches exactly these.
import fs from 'node:fs';
import path from 'node:path';
import {expect, test} from 'bun:test';
import {stringify} from 'yaml';
import {terminalCore} from '../test/helpers/fake-terminal-core.ts';
import {setup} from '../test/helpers/idow-fixture.ts';
import {idowState} from '../test/helpers/idow-state.ts';
import {
	buildAgentResumeCommand,
	resolveSpaceLaunch,
	storedLaunchOf,
} from './agent-launch.ts';
import {fileConfigSource, readConfigOnce} from './config-repository.ts';

const KEY = 'test-abc';

const agentProfiles = {
	opus: {command: 'claude', model: 'opus[1m]', effort: 'high'},
	'claude-args': {
		command: 'claude',
		args: '--verbose',
		env: {CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: '1'},
		resume_args: '--resume {session_id} --fork-session',
	},
	wrapper: {command: 'claude-wrapped', is_claude: true, model: 'opus'},
	codex: {
		command: 'codex',
		args: '--yolo',
		model: 'gpt-6.2-sol',
		effort: 'high',
	},
	'codex-env': {
		command: 'env CODEX_HOME=/x codex',
		model: 'gpt-6.2-sol',
		effort: 'high',
	},
	agy: {command: 'agy', model: 'gemini-4-neon', effort: 'high', mode: 'plan'},
	pi: {command: 'pi', args: '--verbose'},
	opencode: {command: 'opencode', model: 'x', model_args: '--model {model}'},
};

test('a config without brigade launches the lines it always has', async () => {
	const fixture = setup(false, {realStartAgentSession: true});
	fs.writeFileSync(
		path.join(fixture.main, '.pappardelle.local.yml'),
		stringify({
			workspace_aware_agents: false,
			initialization_command: 'address-issue',
			claude: {dangerously_skip_permissions: true},
			agent_profiles: agentProfiles,
		}),
	);
	const {socket} = await terminalCore();
	const extraEnv = {PAPPARDELLE_BACKEND: 'herdr', HC_SOCKET: socket};
	const state = await idowState(fixture);
	const names = ['claude', ...Object.keys(agentProfiles)];
	const lines: Record<string, unknown> = {};
	const sessions = Object.fromEntries(names.map(name => [name, 'session-1']));
	for (const agentProfile of names) {
		state.recordSessions(KEY, sessions);
		const started = async (open: boolean) => {
			await fixture.run({agentProfile, open, extraEnv});
			const args = fs
				.readFileSync(path.join(fixture.runtimeCalls, 'start-space'), 'utf8')
				.trimEnd()
				.split('\n');
			return args[args.indexOf('--') + 1];
		};

		const fresh = await started(false);
		const reopened = await started(true);
		const {load} = await readConfigOnce(
			fileConfigSource({
				paths: {
					homeConfigDir: path.join(fixture.home, '.pappardelle'),
					projectDir: fixture.main,
				},
			}),
		);
		const launch = resolveSpaceLaunch(
			KEY,
			undefined,
			load,
			storedLaunchOf(KEY, state.daos),
		);
		if (launch.kind !== 'launch') throw new Error(launch.kind);
		const {agent} = launch;
		lines[agentProfile] = {
			fresh,
			reopened,
			tui: buildAgentResumeCommand(
				KEY,
				agent.skipPermissions,
				agent.profile,
				agent.sessionId,
				agent.launch,
			),
		};
	}

	const expected = (await Bun.file(
		path.join(import.meta.dir, '../test/fixtures/launch-lines.json'),
	).json()) as Record<string, unknown>;
	expect(lines).toStrictEqual(expected);
});
