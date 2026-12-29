#!/usr/bin/env bun
/**
 * End-to-end verification of claude.model / claude.effort (STA-1829).
 *
 * Walks the whole chain a real workspace takes, using the real artifacts at
 * each step — no mocks, no reimplemented resolution:
 *
 *   1. A throwaway 3-layer config on disk (home / project / local)
 *   2. idowAgentLaunch — the launch idow and the TUI resolve
 *   3. start-agent-session.sh   — launched for real against a throwaway tmux
 *      socket with a `claude` shim on PATH that records its argv, proving the
 *      flags reach the actual command line
 *   4. open-iterm-agent.sh      — the command line its agent pane runs, typed
 *      into a real shell (tmux standing in for iTerm) with a deliberately
 *      hostile model value, proving both quoting layers hold
 *   5. The installed `claude` binary — a live `--model … --effort … --print`
 *      call, proving the flags Pappardelle emits are ones Claude accepts
 *
 * NOT a unit test — run manually with:
 *   bun integration-tests/verify-claude-model-effort.ts
 *
 * Step 5 makes a real (tiny) API call and is skipped with --no-live. Everything
 * else is hermetic: temp dirs, a temp HOME, and per-run tmux sockets. Nothing
 * touches the shared pappardelle_inner socket or a real repo.
 */

import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {getAgentProfile} from '../source/config.ts';
import {idowAgentLaunch} from '../source/idow-launch.ts';
import {loadConfigAt} from '../test/helpers/config-at.ts';
import {requireTmuxGuard} from '../test/helpers/tmux-guard-check.ts';

requireTmuxGuard();

const scriptsDir = path.resolve(import.meta.dir, '..', 'scripts');
const live = !process.argv.includes('--no-live');

let failed = false;

function header(title: string) {
	console.log(`\n${'='.repeat(64)}`);
	console.log(`  ${title}`);
	console.log('='.repeat(64));
}

function pass(msg: string) {
	console.log(`  ✅ ${msg}`);
}

function fail(msg: string) {
	console.log(`  ❌ ${msg}`);
	failed = true;
}

function check(label: string, actual: unknown, expected: unknown) {
	if (actual === expected) {
		pass(`${label} → ${JSON.stringify(actual)}`);
	} else {
		fail(
			`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`,
		);
	}
}

// ── Fixture ────────────────────────────────────────────────────────────────
// Deliberately exercises all three layers at once: home supplies a baseline,
// the project config overrides it, local overrides one profile, and one
// profile clears the global model with "".

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pappa-model-effort-'));
const homeDir = path.join(tmpRoot, 'home');
const projectDir = path.join(tmpRoot, 'project');
fs.mkdirSync(homeDir, {recursive: true});
fs.mkdirSync(projectDir, {recursive: true});

fs.writeFileSync(
	path.join(homeDir, '.pappardelle.yml'),
	`version: 1
claude:
  model: haiku
  effort: low
profiles: {}
`,
);

fs.writeFileSync(
	path.join(projectDir, '.pappardelle.yml'),
	`version: 1
default_profile: backend
claude:
  initialization_command: /do
  dangerously_skip_permissions: true
  model: opus
  effort: high
profiles:
  backend:
    display_name: Backend
    keywords: [backend]
    claude:
      model: sonnet
      effort: medium
  frontend:
    display_name: Frontend
    keywords: [frontend]
  docs:
    display_name: Docs
    keywords: [docs]
    claude:
      model: ""
      effort: ""
`,
);

fs.writeFileSync(
	path.join(projectDir, '.pappardelle.local.yml'),
	`version: 1
profiles:
  frontend:
    claude:
      model: "claude-opus-5[1m]"
`,
);

function cleanup() {
	fs.rmSync(tmpRoot, {recursive: true, force: true});
}

async function main(): Promise<number> {
	console.log('claude.model / claude.effort — end-to-end verification');
	console.log(`Fixture: ${tmpRoot}`);

	header('1. The resolved launch');

	const config = await loadConfigAt({homeConfigDir: homeDir, projectDir});
	const launchFlags = (profile?: string) =>
		idowAgentLaunch(getAgentProfile(config, undefined, profile), {rules: false})
			.agent_launch_flags;
	const backend = launchFlags('backend');
	const frontend = launchFlags('frontend');
	check('no profile', launchFlags(), '--model opus --effort high');
	check(
		'backend (profile override)',
		backend,
		'--model sonnet --effort medium',
	);
	check(
		'frontend (local-config model, inherited effort)',
		frontend,
		"--model 'claude-opus-5[1m]' --effort high",
	);
	check('docs (explicit "") → cleared', launchFlags('docs'), '');

	// ── Step 3: the real launch, argv captured ─────────────────────────────

	header('2. start-agent-session.sh → the real claude command line');

	const shimDir = path.join(tmpRoot, 'shim');
	const shimHome = path.join(tmpRoot, 'shim-home');
	fs.mkdirSync(shimDir, {recursive: true});
	fs.mkdirSync(shimHome, {recursive: true});
	// The launch runs in an interactive zsh; an empty rc keeps zsh's first-run
	// wizard from taking over that shell.
	fs.writeFileSync(path.join(shimHome, '.zshrc'), '');

	function launch(
		issueKey: string,
		flags: string[],
	): {argv: string; socket: string} {
		const argvLog = path.join(tmpRoot, `argv-${issueKey}.log`);
		fs.writeFileSync(
			path.join(shimDir, 'claude'),
			`#!/bin/bash\nprintf '%s\\n' "$*" >> ${JSON.stringify(argvLog)}\nexit 0\n`,
		);
		fs.chmodSync(path.join(shimDir, 'claude'), 0o755);

		const worktree = path.join(tmpRoot, `wt-${issueKey}`);
		fs.mkdirSync(worktree, {recursive: true});
		const socket = `pappa_verify_${process.pid}_${issueKey}`;

		execFileSync(
			'bash',
			[
				path.join(scriptsDir, 'start-agent-session.sh'),
				'--issue-key',
				issueKey,
				'--repo-name',
				`pappaverify${process.pid}`,
				'--worktree',
				worktree,
				'--agent-session',
				`agent-pappaverify${process.pid}-${issueKey}`,
				'--companion-session',
				`companion-pappaverify${process.pid}-${issueKey}`,
				'--legacy-agent-session',
				`claude-pappaverify${process.pid}-${issueKey}`,
				...flags,
			],
			{
				encoding: 'utf-8',
				env: {
					...process.env,
					PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
					// A throwaway HOME keeps the developer's ~/.zshrc from putting the
					// real claude ahead of the shim, and keeps the pre-trust write out
					// of the real ~/.claude.json.
					HOME: shimHome,
					PAPPARDELLE_TMUX_SOCKET: socket,
				},
			},
		);

		// The session starts claude asynchronously; give it a moment to run the shim.
		Bun.sleepSync(1500);
		const argv = fs.existsSync(argvLog)
			? (fs.readFileSync(argvLog, 'utf-8').split('\n')[0] ?? '')
			: '';
		try {
			execFileSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'});
		} catch {
			// Server already gone — nothing to tear down.
		}
		return {argv, socket};
	}

	const withFlags = launch('VERIFY-1', ['--agent-launch-flags', backend]);
	check(
		'resolved backend values reach claude',
		withFlags.argv,
		'--model sonnet --effort medium --name VERIFY-1 --continue',
	);

	const exotic = launch('VERIFY-2', ['--agent-launch-flags', frontend]);
	check(
		'bracketed model id reaches claude intact',
		exotic.argv,
		'--model claude-opus-5[1m] --effort high --name VERIFY-2 --continue',
	);

	const bare = launch('VERIFY-3', []);
	check(
		'off by default: no flags → command line unchanged',
		bare.argv,
		'--name VERIFY-3 --continue',
	);

	// ── Step 4: the terminal launchers' command line ───────────────────────
	// The string a terminal launcher's pane runs crosses two shells.
	// --print-command returns its exact bytes, so we can run them through a
	// real shell (driven by tmux, standing in for iTerm) and see what
	// `claude` actually receives.

	header('3. open-iterm-agent.sh → command line');

	// Deliberately hostile: if either quoting layer leaks, this writes the
	// canary file instead of reaching claude as one literal argument.
	const canary = path.join(tmpRoot, 'pwned.txt');
	const hostileModel = `ev"il; echo PWNED > ${canary}`;
	const argvLog = path.join(tmpRoot, 'argv-iterm.log');
	fs.writeFileSync(
		path.join(shimDir, 'claude'),
		`#!/bin/bash\n{ for a in "$@"; do printf '<%s>' "$a"; done; printf '\\n'; } >> ${JSON.stringify(argvLog)}\nexit 0\n`,
	);
	fs.chmodSync(path.join(shimDir, 'claude'), 0o755);

	const innerSocket = `pappa_verify_as_inner_${process.pid}`;
	const outerSocket = `pappa_verify_as_outer_${process.pid}`;
	const worktree = path.join(tmpRoot, 'wt-iterm');
	fs.mkdirSync(worktree, {recursive: true});

	const line = execFileSync(
		'bash',
		[
			path.join(scriptsDir, 'open-iterm-agent.sh'),
			'--worktree',
			worktree,
			'--issue-key',
			'VERIFY-4',
			'--repo-name',
			`pappaverify${process.pid}`,
			'--agent-session',
			`agent-pappaverify${process.pid}-VERIFY-4`,
			'--companion-session',
			`companion-pappaverify${process.pid}-VERIFY-4`,
			'--no-prompt',
			'--agent-launch-flags',
			// Quoted for the inner shell the way quoteLaunchValue
			// renders a value that isn't a bare token.
			`--model '${hostileModel.replaceAll("'", String.raw`'\''`)}' --effort medium`,
			'--companion-command',
			'',
			'--print-command',
		],
		{
			encoding: 'utf-8',
			env: {...process.env, PAPPARDELLE_TMUX_SOCKET: innerSocket},
		},
	)
		.split('\n')[0]!
		.trim();

	const shimEnv = {
		...process.env,
		PATH: `${shimDir}:${process.env['PATH'] ?? ''}`,
		HOME: shimHome,
	};
	// tmux stands in for iTerm, and the line is typed into its shell.
	execFileSync(
		'tmux',
		['-L', outerSocket, 'new-session', '-d', '-s', 'driver', '-c', tmpRoot],
		{env: shimEnv},
	);
	execFileSync(
		'tmux',
		['-L', outerSocket, 'send-keys', '-t', 'driver', line, 'Enter'],
		{
			env: shimEnv,
		},
	);
	Bun.sleepSync(4000);

	const argv = fs.existsSync(argvLog)
		? (fs.readFileSync(argvLog, 'utf-8').split('\n')[0] ?? '')
		: '';
	check(
		'hostile model value arrives as one literal argument',
		argv,
		`<--model><${hostileModel}><--effort><medium><--name><VERIFY-4><--continue>`,
	);
	if (fs.existsSync(canary)) {
		fail('shell injection succeeded — the quoting leaked');
	} else {
		pass('no injection: the value was quoted, never executed');
	}

	for (const socket of [outerSocket, innerSocket]) {
		try {
			execFileSync('tmux', ['-L', socket, 'kill-server'], {stdio: 'ignore'});
		} catch {
			// Server already gone — nothing to tear down.
		}
	}

	// ── Step 5: does the installed claude actually accept these? ───────────

	header('5. live claude — are the emitted flags accepted?');

	if (!live) {
		pass('skipped (--no-live)');
	} else {
		try {
			const out = execFileSync(
				'claude',
				[
					'--model',
					'sonnet',
					'--effort',
					'low',
					'--print',
					'Reply with exactly: PAPPARDELLE_OK',
				],
				{encoding: 'utf-8', timeout: 120_000},
			);
			if (out.includes('PAPPARDELLE_OK')) {
				pass(`claude --model sonnet --effort low → ${out.trim().slice(0, 60)}`);
			} else {
				fail(`unexpected reply from live claude: ${out.trim().slice(0, 200)}`);
			}
		} catch (error) {
			fail(
				`live claude rejected the flags: ${
					error instanceof Error ? error.message.split('\n')[0] : String(error)
				}`,
			);
		}
	}

	header('Summary');
	if (failed) {
		fail('Some checks failed — see above');
		cleanup();
		return 1;
	}
	pass('Every layer agrees: config → resolvers → launch → claude');
	cleanup();

	return 0;
}

try {
	process.exitCode = await main();
} catch (error) {
	cleanup();
	throw error;
}
