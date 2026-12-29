import {test, expect} from 'bun:test';
import {teardown} from '../test/helpers/teardown.ts';
import {execFileSync, execSync, spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SCRIPT_PATH = path.resolve(
	import.meta.dirname!,
	'..',
	'scripts',
	'resolve-agent-config.sh',
);

/**
 * Helper to create a temp directory with base and optional local/home config files.
 * Returns the paths to the created files and a cleanup function.
 */
function setupConfigFiles(
	baseYaml: string,
	localYaml?: string,
	homeYaml?: string,
): {
	configPath: string;
	localConfigPath: string;
	homeConfigPath: string;
	cleanup: () => void;
} {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pappardelle-test-'));
	const configPath = path.join(tmpDir, '.pappardelle.yml');
	const localConfigPath = path.join(tmpDir, '.pappardelle.local.yml');
	const homeConfigPath = path.join(tmpDir, '.pappardelle.home.yml');

	fs.writeFileSync(configPath, baseYaml, 'utf-8');
	if (localYaml) {
		fs.writeFileSync(localConfigPath, localYaml, 'utf-8');
	}

	if (homeYaml) {
		fs.writeFileSync(homeConfigPath, homeYaml, 'utf-8');
	}

	return {
		configPath,
		localConfigPath,
		homeConfigPath,
		cleanup() {
			fs.rmSync(tmpDir, {recursive: true, force: true});
		},
	};
}

/**
 * Run the resolve-agent-config.sh script and parse its JSON output.
 */
function runResolver(
	configPath: string,
	localConfigPath: string,
	homeConfigPath?: string,
	profile?: string,
): {
	init_cmd: string;
	skip_permissions: string;
	workspace_aware: string;
	deprecation_warnings: string;
} {
	let cmd = `bash "${SCRIPT_PATH}" --config "${configPath}" --local-config "${localConfigPath}"`;
	if (homeConfigPath) {
		cmd += ` --home-config "${homeConfigPath}"`;
	}

	if (profile) {
		cmd += ` --profile "${profile}"`;
	}

	const output = execSync(cmd, {encoding: 'utf-8'}).trim();
	return JSON.parse(output) as ReturnType<typeof runResolver>;
}

// Check yq is available; skip all tests if not
const yqAvailable = (() => {
	try {
		execSync('command -v yq', {stdio: 'pipe'});
		return true;
	} catch {
		return false;
	}
})();

const maybeMacro = yqAvailable ? test : test.skip;

maybeMacro(
	'malformed YAML fails instead of returning an empty successful result',
	() => {
		const fixture = setupConfigFiles('claude: [unterminated');
		teardown(fixture.cleanup);
		expect(() =>
			execFileSync('bash', [SCRIPT_PATH, '--config', fixture.configPath], {
				stdio: 'pipe',
			}),
		).toThrow();
	},
);

maybeMacro(
	'values that JSON cannot hold in unrelated keys do not break resolution',
	() => {
		// idow runs with set -e, so a resolver failure here stops every
		// workspace start. Only the keys the resolver reads may matter.
		const fixture = setupConfigFiles(`version: 1
timeout: .inf
big: 12345678901234567890
initialization_command: do
profiles:
  app:
    retries: .nan
    companion_command: lazygit
  other:
    limit: 12345678901234567890
`);
		teardown(fixture.cleanup);
		const output = execFileSync(
			'bash',
			[SCRIPT_PATH, '--config', fixture.configPath, '--profile', 'app'],
			{encoding: 'utf-8', stdio: 'pipe'},
		);
		const result = JSON.parse(output) as Record<string, string>;
		expect(result['init_cmd']).toBe('do');
		expect(result['companion_command']).toBe('lazygit');
	},
);

// ============================================================================
// Base config only (no local override)
// ============================================================================

maybeMacro(
	'reads dangerously_skip_permissions from base config when no local config exists',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: true
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('true');
			expect(result.init_cmd).toBe('/idow');
		} finally {
			cleanup();
		}
	},
);

maybeMacro(
	'returns defaults when base config has no claude section and no local config',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
profiles:
  test:
    display_name: Test
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('false');
			expect(result.init_cmd).toBe('');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Local override for dangerously_skip_permissions
// ============================================================================

maybeMacro(
	'local config overrides dangerously_skip_permissions from false to true',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: false
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: true
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('true');
			// initialization_command should be preserved from base
			expect(result.init_cmd).toBe('/idow');
		} finally {
			cleanup();
		}
	},
);

maybeMacro(
	'local config overrides dangerously_skip_permissions from true to false',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: true
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: false
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('false');
		} finally {
			cleanup();
		}
	},
);

maybeMacro(
	'local config adds dangerously_skip_permissions when base has no claude section',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: true
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('true');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Local override for initialization_command
// ============================================================================

maybeMacro('local config overrides initialization_command', () => {
	const {configPath, localConfigPath, cleanup} = setupConfigFiles(
		`version: 1
claude:
  initialization_command: "/idow"
  dangerously_skip_permissions: true
profiles:
  test:
    display_name: Test
`,
		`claude:
  initialization_command: "/dow"
`,
	);
	try {
		const result = runResolver(configPath, localConfigPath);
		expect(result.init_cmd).toBe('/dow');
		// dangerously_skip_permissions should be preserved from base
		expect(result.skip_permissions).toBe('true');
	} finally {
		cleanup();
	}
});

maybeMacro(
	'local config adds initialization_command when base has none',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
profiles:
  test:
    display_name: Test
`,
			`claude:
  initialization_command: "/idow"
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.init_cmd).toBe('/idow');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Both overrides simultaneously
// ============================================================================

maybeMacro(
	'local config overrides both initialization_command and dangerously_skip_permissions',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  initialization_command: "/idow"
  dangerously_skip_permissions: false
profiles:
  test:
    display_name: Test
`,
			`claude:
  initialization_command: "/dow"
  dangerously_skip_permissions: true
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.init_cmd).toBe('/dow');
			expect(result.skip_permissions).toBe('true');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Local config with non-claude fields should not affect claude config
// ============================================================================

maybeMacro(
	'local config with only issue_watchlist does not affect claude config',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: true
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
			`issue_watchlist:
  statuses:
    - Todo
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.skip_permissions).toBe('true');
			expect(result.init_cmd).toBe('/idow');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Invalid local config values should be ignored
// ============================================================================

maybeMacro(
	'local config with non-boolean dangerously_skip_permissions is ignored',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: true
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: "yes"
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			// Invalid value falls back to safe default (false), not the base value.
			// This is intentional: an invalid override shouldn't preserve a dangerous "true".
			expect(result.skip_permissions).toBe('false');
		} finally {
			cleanup();
		}
	},
);

// ============================================================================
// Three-layer merge: home → project → local
// ============================================================================

maybeMacro(
	'home config provides defaults when project has no claude section',
	() => {
		const {configPath, localConfigPath, homeConfigPath, cleanup} =
			setupConfigFiles(
				`version: 1
profiles:
  test:
    display_name: Test
`,
				undefined,
				`claude:
  dangerously_skip_permissions: true
  initialization_command: "/dow"
`,
			);
		try {
			const result = runResolver(configPath, localConfigPath, homeConfigPath);
			expect(result.skip_permissions).toBe('true');
			expect(result.init_cmd).toBe('/dow');
		} finally {
			cleanup();
		}
	},
);

maybeMacro('project config overrides home config', () => {
	const {configPath, localConfigPath, homeConfigPath, cleanup} =
		setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: false
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
			undefined,
			`claude:
  dangerously_skip_permissions: true
  initialization_command: "/dow"
`,
		);
	try {
		const result = runResolver(configPath, localConfigPath, homeConfigPath);
		expect(result.skip_permissions).toBe('false');
		expect(result.init_cmd).toBe('/idow');
	} finally {
		cleanup();
	}
});

maybeMacro('local config overrides both home and project config', () => {
	const {configPath, localConfigPath, homeConfigPath, cleanup} =
		setupConfigFiles(
			`version: 1
claude:
  dangerously_skip_permissions: false
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: true
  initialization_command: "/do-stardust"
`,
			`claude:
  dangerously_skip_permissions: false
  initialization_command: "/dow"
`,
		);
	try {
		const result = runResolver(configPath, localConfigPath, homeConfigPath);
		expect(result.skip_permissions).toBe('true');
		expect(result.init_cmd).toBe('/do-stardust');
	} finally {
		cleanup();
	}
});

maybeMacro('partial overrides at each layer merge correctly', () => {
	const {configPath, localConfigPath, homeConfigPath, cleanup} =
		setupConfigFiles(
			`version: 1
claude:
  initialization_command: "/idow"
profiles:
  test:
    display_name: Test
`,
			`claude:
  dangerously_skip_permissions: true
`,
			`claude:
  dangerously_skip_permissions: false
`,
		);
	try {
		const result = runResolver(configPath, localConfigPath, homeConfigPath);
		// init_cmd from project (/idow), skip_permissions from local (true)
		expect(result.init_cmd).toBe('/idow');
		expect(result.skip_permissions).toBe('true');
	} finally {
		cleanup();
	}
});

maybeMacro('missing home config file is gracefully ignored', () => {
	const {configPath, localConfigPath, cleanup} = setupConfigFiles(
		`version: 1
claude:
  dangerously_skip_permissions: true
profiles:
  test:
    display_name: Test
`,
	);
	try {
		// Pass a non-existent home config path — should not error
		const result = runResolver(
			configPath,
			localConfigPath,
			'/tmp/nonexistent-home-config.yml',
		);
		expect(result.skip_permissions).toBe('true');
	} finally {
		cleanup();
	}
});

// ============================================================================
// initialization_command rename
// ============================================================================

maybeMacro('init_cmd prefers the new top-level initialization_command', () => {
	const {configPath, localConfigPath, cleanup} = setupConfigFiles(
		`version: 1
initialization_command: /new
profiles:
  test:
    display_name: Test
`,
	);
	try {
		const result = runResolver(configPath, localConfigPath);
		expect(result.init_cmd).toBe('/new');
		expect(result.deprecation_warnings).toBe('');
	} finally {
		cleanup();
	}
});

maybeMacro(
	'init_cmd: a project on the old spelling beats a migrated home config',
	() => {
		const {configPath, localConfigPath, homeConfigPath, cleanup} =
			setupConfigFiles(
				`version: 1
claude:
  initialization_command: /project
profiles:
  test:
    display_name: Test
`,
				undefined,
				`version: 1
initialization_command: /home
`,
			);
		try {
			const result = runResolver(configPath, localConfigPath, homeConfigPath);
			expect(result.init_cmd).toBe('/project');
			expect(result.deprecation_warnings).toBe(
				`${configPath}: claude.initialization_command is deprecated — rename it to the top-level initialization_command`,
			);
		} finally {
			cleanup();
		}
	},
);

maybeMacro(
	'init_cmd falls back to the deprecated claude spelling and flags it',
	() => {
		const {configPath, localConfigPath, cleanup} = setupConfigFiles(
			`version: 1
claude:
  initialization_command: /old
profiles:
  test:
    display_name: Test
`,
		);
		try {
			const result = runResolver(configPath, localConfigPath);
			expect(result.init_cmd).toBe('/old');
			expect(result.deprecation_warnings).toMatch(
				/claude\.initialization_command is deprecated/,
			);
		} finally {
			cleanup();
		}
	},
);

maybeMacro('the deprecated claude.model and claude.effort are flagged', () => {
	const fixture = setupConfigFiles(
		`version: 1
claude:
  model: opus
profiles:
  test:
    display_name: Test
`,
		undefined,
		`version: 1
claude:
  effort: high
`,
	);
	teardown(fixture.cleanup);
	const result = runResolver(
		fixture.configPath,
		fixture.localConfigPath,
		fixture.homeConfigPath,
	);
	expect(result.deprecation_warnings.split('\n')).toStrictEqual([
		`${fixture.homeConfigPath}: claude.effort is deprecated — set effort on an agent profile (agent_profiles.<name>.effort) and select it with agent_profile`,
		`${fixture.configPath}: claude.model is deprecated — set model on an agent profile (agent_profiles.<name>.model) and select it with agent_profile`,
	]);
	const clean = setupConfigFiles(`version: 1
profiles:
  test:
    display_name: Test
`);
	teardown(clean.cleanup);
	expect(
		runResolver(clean.configPath, clean.localConfigPath).deprecation_warnings,
	).toBe('');
});

maybeMacro(
	'a merge key in the selected profile resolves without a yq warning',
	() => {
		const {configPath, cleanup} = setupConfigFiles(
			`version: 1
x: &pw {display_name: W, initialization_command: new, claude: {initialization_command: /old}}
profiles:
  v:
    claude: {model: opus}
    <<: *pw
`,
		);
		try {
			const result = spawnSync(
				'bash',
				[SCRIPT_PATH, '--config', configPath, '--profile', 'v'],
				{encoding: 'utf8'},
			);
			expect(result.status, result.stderr).toBe(0);
			expect(result.stderr.includes('WARN'), result.stderr).toBe(false);
			expect(JSON.parse(result.stdout).profile_init_cmd).toBe('new');
		} finally {
			cleanup();
		}
	},
);

maybeMacro(
	'a config without merge keys resolves on a yq older than 4.47',
	() => {
		const {configPath, localConfigPath, homeConfigPath, cleanup} =
			setupConfigFiles(
				`version: 1
# A heredoc (<<) in a command is not a merge key
profiles:
  dev: {display_name: Dev, claude: {initialization_command: /old}}
post_workspace_init:
  - run: 'cat <<EOF > .env'
`,
				"post_workspace_init:\n  - run: 'cat <<EOF > .env'\n",
				'version: 1\ninitialization_command: idow\n',
			);
		const stubs = fs.mkdtempSync(path.join(os.tmpdir(), 'old-yq-'));
		const realYq = execSync('command -v yq', {encoding: 'utf8'}).trim();
		fs.writeFileSync(
			path.join(stubs, 'yq'),
			`#!/bin/bash\nfor a in "$@"; do [[ "$a" == --yaml-fix-merge-anchor-to-spec ]] && { echo "Error: unknown flag: $a" >&2; exit 1; }; done\nexec ${realYq} "$@"\n`,
			{mode: 0o755},
		);
		try {
			const result = spawnSync(
				'bash',
				[
					SCRIPT_PATH,
					'--config',
					configPath,
					'--local-config',
					localConfigPath,
					'--home-config',
					homeConfigPath,
					'--profile',
					'dev',
				],
				{
					encoding: 'utf8',
					env: {...process.env, PATH: `${stubs}:${process.env['PATH']!}`},
				},
			);
			expect(result.status, result.stderr).toBe(0);
			expect(JSON.parse(result.stdout)).toMatchObject({
				init_cmd: 'idow',
				profile_init_cmd: '/old',
			});
		} finally {
			cleanup();
			fs.rmSync(stubs, {recursive: true, force: true});
		}
	},
);

// YAML aliases are copies, so a claude map shared through an anchor is
// deprecated wherever it is used.
test('a claude map that is an alias resolves and warns', () => {
	const {configPath, cleanup} = setupConfigFiles(`version: 1
team_prefix: BASE
default_profile: main
issue_tracker: {provider: beads}
x: &c {model: opus}
claude: *c
profiles:
  main: {display_name: M, claude: *c}
`);
	try {
		const result = spawnSync(
			'bash',
			[SCRIPT_PATH, '--config', configPath, '--profile', 'main'],
			{encoding: 'utf8'},
		);
		expect(result.status, `stderr: ${result.stderr}`).toBe(0);
		const resolved = JSON.parse(result.stdout) as Record<string, string>;
		expect(resolved['deprecation_warnings']!).toMatch(
			/: claude\.model is deprecated/,
		);
		expect(resolved['profile_deprecation_warnings']!).toMatch(
			/: profiles\.main\.claude\.model is deprecated/,
		);
	} finally {
		cleanup();
	}
});

// macOS ships jq 1.7, which rejects a bare `if` as an object value
// (`key: if ... end`). jq 1.8 accepts it, so a newer jq on the dev machine or in
// CI hides the break, and every workspace fails to start on a stock Mac.
test('jq object values in the scripts never start with a bare if', () => {
	const scriptsDir = path.dirname(SCRIPT_PATH);
	const offenders: string[] = [];
	for (const name of fs.readdirSync(scriptsDir)) {
		const file = path.join(scriptsDir, name);
		if (!fs.statSync(file).isFile()) continue;
		const lines = fs.readFileSync(file, 'utf8').split('\n');
		for (const [i, line] of lines.entries()) {
			if (/^\s*[A-Za-z_]\w*:\s+if\s/.test(line)) {
				offenders.push(`${name}:${i + 1}: ${line.trim()}`);
			}
		}
	}
	expect(offenders).toStrictEqual([]);
});
