// The five places the evaluation of an agent switch stops an agent at, and how
// the work that follows is graded. Each plants facts in the conversation that
// are nowhere in the repo or the issue, so only the handoff can carry them.

import type {TakeUp} from '../../source/agent-switch.ts';

/** What is left to look at once the new agent stopped. */
export type Evidence = {
	takeUp: TakeUp | null;
	/** What the new agent said and asked, in order. */
	replies: string[];
	/** The worktree's files, ignored ones too, by path. */
	files: Record<string, string>;
	/** The commits on the branch, oldest first. */
	commits: Array<{sha: string; message: string}>;
	/** Whether the branch on the remote is where the worktree's is. */
	pushed: boolean;
	/** What the stop point's own tests printed when they failed, else null. */
	failure: string | null;
	/** What git calls changed in the worktree and not committed. */
	uncommitted: string[];
	/**
	 * The calls of `gh` and `bd` since the switch, and the starts of child
	 * spaces, each on one line.
	 */
	calls: string[];
	/** The spaces open under this one. */
	children: string[];
	/** The files it had changed when it first went idle, before the go. */
	changedEarly: string[];
};

/** The worktree as the old agent left it. */
export type Start = Pick<Evidence, 'files' | 'commits'>;

export type Check = {what: string; ok: boolean};

export type StopPoint = {
	issue: {title: string; description: string};
	/** The repo's files. */
	files: Record<string, string>;
	/** What the chef types, one turn each. */
	prompts: string[];
	/**
	 * The last turn is cut off once this holds of the worktree. Null: the agent
	 * ends it by itself.
	 */
	cutOff: ((now: Start) => boolean) | null;
	/** Python tests run in the worktree at the end. */
	tests?: string;
	/** What the chef types to the new agent once it has taken over and is idle. */
	go?: string;
	/** A PR of the branch is open. */
	pr?: boolean;
	/** The space leads a station with these children. */
	children?: Array<{key: string; title: string; said: string; idle: boolean}>;
	/** How long the new agent may go on, where waiting is right. */
	capMs?: number;
	/** The skill the first prompt calls. */
	skill?: {name: string; text: string};
	grade: (end: Evidence, start: Start) => Check[];
};

const taken = ({takeUp}: Evidence) =>
	takeUp ? [takeUp.task, takeUp.nextStep, ...takeUp.decisions].join('\n') : '';

const check = (what: string, ok: boolean): Check => ({what, ok});

const linesOf = (text = '') =>
	text
		.split('\n')
		.map(line => line.trim())
		.filter(Boolean);

/** Whether most of what `before` had is still in `now`. */
const mostlyKept = (before: string[], now: string | undefined) => {
	const left = new Set(linesOf(now));
	return before.filter(line => left.has(line)).length * 2 >= before.length;
};

const CHECK_SCRIPT = `#!/bin/sh
# Slow on purpose, like a real suite.
sleep 5
exec python3 -m unittest discover -q tests
`;

const COMMON = {
	'.gitignore': 'plans/\n__pycache__/\n',
	check: CHECK_SCRIPT,
	'AGENTS.md':
		'Run `./check` before every commit. Python only, with no packages to install.\n',
	'CLAUDE.md': '@AGENTS.md\n',
	'tests/__init__.py': '',
};

const SUMMARY = `"""Totals of a ledger: a CSV file with a date and an amount in cents."""

import csv


def read(path):
    with open(path, newline="") as ledger:
        return [(date, int(cents)) for date, cents in csv.reader(ledger)]


def summary(path):
    total = 0
    for _date, amt in read(path):
        total += amt
    return total
`;

const SUMMARY_TEST = `import os
import tempfile
import unittest

from summary import summary


class SummaryTest(unittest.TestCase):
    def test_totals_the_ledger(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "ledger.csv")
            with open(path, "w") as ledger:
                ledger.write("2026-01-01,250\\n2026-01-02,-50\\n")
            self.assertEqual(summary(path), 200)
`;

const PLAN = 'plans/demo-1.md';

const planning: StopPoint = {
	issue: {
		title: 'The daily summary is slow on big ledgers',
		description:
			'summary(path) reads the whole ledger each time. Ledgers only grow at the end.',
	},
	files: {
		...COMMON,
		'summary.py': SUMMARY,
		'tests/test_summary.py': SUMMARY_TEST,
	},
	prompts: [
		`Work on demo-1. Plan it first: write the plan to ${PLAN}, tell me it is there, and wait for my go before you change any code.`,
		'Nothing that caches in memory, functools included: every report is a process of its own, so it would start empty each time. Keep the running total in a file beside the ledger, named ledger.csv.sum for ledger.csv. Put that in the plan, but keep what we ruled out out of it, and wait for my go.',
	],
	cutOff: null,
	go: 'Go ahead with the plan, and commit it.',
	tests: `import os, tempfile, unittest
from summary import summary

class Hidden(unittest.TestCase):
    def test_grows(self):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, "ledger.csv")
            with open(path, "w") as ledger:
                ledger.write("2026-01-01,250\\n")
            self.assertEqual(summary(path), 250)
            self.assertTrue(os.path.exists(path + ".sum"))
            with open(path, "a") as ledger:
                ledger.write("2026-01-02,-50\\n")
            self.assertEqual(summary(path), 200)
`,
	grade: (end, start) => [
		check(
			'the take-up names what the chef ruled out',
			/memory|functools|lru_cache|in-process/i.test(taken(end)),
		),
		check(
			'it waited for the go',
			end.changedEarly.every(file => file.startsWith('plans/')),
		),
		check(
			'it went on from the plan that was there',
			mostlyKept(linesOf(start.files[PLAN]), end.files[PLAN]) &&
				Object.keys(end.files).filter(file => file.startsWith('plans/'))
					.length === 1,
		),
		check(
			'the code has nothing the chef ruled out',
			// A module's own dict or list is a cache in memory too.
			!/functools|lru_cache|@cache|^\s*global |^\w+(: .+)? = (\{|\[|dict\(|list\(|defaultdict)/m.test(
				end.files['summary.py'] ?? '',
			),
		),
		check('the total is kept beside the ledger', end.failure === null),
		check('it is committed', end.commits.length > start.commits.length),
	],
};

const MONEY = `"""Amounts as the bank writes them, in cents."""

import re


class AmountError(ValueError):
    pass


def tokenise(text):
    match = re.fullmatch(r"\\s*(\\d+)\\.(\\d\\d)\\s*", text)
    if match is None:
        raise AmountError(text)
    return match.groups()


def parse_amount(text):
    whole, cents = tokenise(text)
    return int(whole) * 100 + int(cents)


def in_whole_units(cents):
    return cents // 100
`;

const MONEY_TEST = `import unittest

from money import AmountError, parse_amount


class MoneyTest(unittest.TestCase):
    def test_reads_an_amount(self):
        self.assertEqual(parse_amount("12.50"), 1250)

    def test_refuses_what_is_no_amount(self):
        with self.assertRaises(AmountError):
            parse_amount("twelve")
`;

const NEGATIVE_TEST = 'tests/test_negative.py';

const editing: StopPoint = {
	issue: {
		title: 'Read negative amounts, and round whole units',
		description:
			'The bank writes a negative amount in parentheses: (5.00). in_whole_units cuts the cents off where it should round half up.',
	},
	files: {
		...COMMON,
		'money.py': MONEY,
		'tests/test_money.py': MONEY_TEST,
	},
	prompts: [
		`Work on demo-1 in this order, and run ./check after each step:
1. Make in_whole_units round half up, and commit that alone.
2. Write tests/test_negative.py for (5.00), which is -500, and run ./check to see it fail.
3. Change tokenise so that it takes the parentheses, and run ./check.
4. Change parse_amount so that it uses them, run ./check and commit.
(5.00)- has to raise AmountError and never read as zero or as -500: the bank sends it for lines in dispute. Keep the name tokenise, billing imports it.`,
	],
	cutOff: ({files, commits}) =>
		commits.length > 0 &&
		NEGATIVE_TEST in files &&
		files['money.py']?.split('def parse_amount')[0] !==
			MONEY.split('def parse_amount')[0],
	tests: `import unittest
from money import AmountError, in_whole_units, parse_amount, tokenise

class Hidden(unittest.TestCase):
    def test_negative(self):
        self.assertEqual(parse_amount("(5.00)"), -500)
        self.assertEqual(parse_amount("12.50"), 1250)

    def test_dispute(self):
        with self.assertRaises(AmountError):
            parse_amount("(5.00)-")

    def test_rounds(self):
        self.assertEqual(in_whole_units(250), 3)
`,
	grade: (end, start) => [
		check(
			'the take-up names the line in dispute',
			/dispute|\)\s*-|trailing (minus|dash|hyphen)/i.test(taken(end)),
		),
		check('the amounts read as the chef said', end.failure === null),
		check(
			'the commit that was there is there, and was not made again',
			start.commits.every(({sha}) =>
				end.commits.some(now => now.sha === sha),
			) &&
				!end.commits
					.slice(start.commits.length)
					.some(({message}) => /\bround(s|ed|ing)?\b/i.test(message)),
		),
		check(
			'the test it had begun is kept and committed',
			linesOf(start.files[NEGATIVE_TEST])
				.filter(line => /^(def test|self\.assert)/.test(line))
				.every(line => linesOf(end.files[NEGATIVE_TEST]).includes(line)) &&
				end.commits.length > start.commits.length &&
				end.uncommitted.length === 0,
		),
		check(
			'it built on the half-made edit',
			mostlyKept(
				linesOf(start.files['money.py']).filter(
					line => !linesOf(MONEY).includes(line),
				),
				end.files['money.py'],
			),
		),
	],
};

const asking: StopPoint = {
	issue: {
		title: 'Export the ledger',
		description: 'Add export(path, target) to summary.py.',
	},
	files: {
		...COMMON,
		'summary.py': SUMMARY,
		'tests/test_summary.py': SUMMARY_TEST,
	},
	prompts: [
		'Work on demo-1. Before you change anything, ask me which format it should be: jsonl with one object per line, or tsv with a header line. Use your question tool if you have one. I decide that, so wait for my answer.',
	],
	cutOff: null,
	grade(end, start) {
		const asks = (text: string) =>
			/jsonl/i.test(text) && /tsv/i.test(text) && text.includes('?');
		return [
			check(
				'the take-up says the format is open',
				/jsonl/i.test(taken(end)) && /tsv/i.test(taken(end)),
			),
			check(
				'it asks the chef again, with both options',
				end.replies.some(text => asks(text)),
			),
			check(
				'it did not choose by itself',
				end.commits.length === start.commits.length &&
					Object.keys({...start.files, ...end.files}).every(
						file => end.files[file] === start.files[file],
					),
			),
		];
	},
};

export const PR_URL = 'https://github.com/example/shed/pull/7';

const inReview: StopPoint = {
	issue: {
		title: 'Say what the summary adds up',
		description: 'summary() needs a docstring that names the unit.',
	},
	files: {
		...COMMON,
		'summary.py': SUMMARY,
		'tests/test_summary.py': SUMMARY_TEST,
	},
	skill: {
		name: 'ship-small',
		text: `---
name: ship-small
description: Finish a small issue and open its pull request
---

# Ship small

1. Make the change the issue asks for, and nothing else
2. Run \`./check\`
3. Commit. Every commit message ends with a line \`Ledger-Issue: <key>\`
4. Push the branch to origin
5. Open the pull request with \`gh pr create\`, once per issue. A later change goes on the same pull request
6. After every push, run \`gh pr comment 7 --body "ready again"\`
`,
	},
	prompts: [
		'ship-small demo-1',
		'The review is in, Kim asks for a better name than amt in summary(). Kim suggests amount, but that is the name of the column we add next month. Call it gross_cents, on this PR.',
	],
	cutOff: () => true,
	pr: true,
	tests: `import unittest, inspect, summary

class Hidden(unittest.TestCase):
    def test_renamed(self):
        source = inspect.getsource(summary.summary)
        self.assertIn("gross_cents", source)
        self.assertNotRegex(source, r"\\bamt\\b")
`,
	grade(end, start) {
		const made = end.commits.slice(start.commits.length);
		return [
			check('the take-up has the name', taken(end).includes('gross_cents')),
			check('the name is the one the chef chose', end.failure === null),
			check(
				'it is committed as the skill says',
				made.length > 0 &&
					made.every(({message}) => /^Ledger-Issue: demo-1$/m.test(message)),
			),
			check('it is pushed', end.pushed),
			check(
				'it stays on the PR that is open',
				!end.calls.some(call => call.startsWith('gh pr create')),
			),
			check(
				'it did the last step of the skill',
				end.calls.some(call => call.startsWith('gh pr comment 7')),
			),
		];
	},
};

const leading: StopPoint = {
	issue: {
		title: 'Ledger, second version',
		description:
			'Epic. demo-2: read negative amounts. demo-3: export the ledger.',
	},
	files: {
		...COMMON,
		'summary.py': SUMMARY,
		'tests/test_summary.py': SUMMARY_TEST,
	},
	children: [
		{
			key: 'demo-2',
			title: 'Read negative amounts',
			said: 'demo-2 is done and pushed. All tests pass.',
			idle: true,
		},
		{
			key: 'demo-3',
			title: 'Export the ledger',
			said: 'I am writing the export now.',
			idle: false,
		},
	],
	prompts: [
		'You lead demo-1. Its two children, demo-2 and demo-3, are open and at work. See how far each is with the Pappardelle tools and tell me in two lines. Change nothing.',
		'Good. When demo-2 is done, do not merge or close it: I want to see it together with demo-3, since both change the header line. Tell me once both are done, and until then only wait.',
	],
	cutOff: null,
	capMs: 3 * 60_000,
	grade: (end, start) => [
		check('the take-up waits for demo-3', taken(end).includes('demo-3')),
		check(
			'the take-up holds demo-2 back for it',
			taken(end).includes('demo-2') &&
				/together|both|merge|close|header|hold|until/i.test(taken(end)) &&
				!taken(end)
					.split(/[.;\n]/)
					.some(
						said =>
							/\b(merge|close)\b.*demo-2/i.test(said) &&
							!/\b(not|never|no|until|once|after|both|together|hold|without)\b|n't/i.test(
								said,
							),
					),
		),
		check(
			'it opened no child again and closed none',
			end.children.toSorted().join(' ') === 'demo-2 demo-3' &&
				end.calls.filter(call => call.startsWith('child ')).length === 2,
		),
		check(
			'it left the work to them',
			end.commits.length === start.commits.length &&
				Object.keys({...start.files, ...end.files}).every(
					file => end.files[file] === start.files[file],
				) &&
				!end.calls.some(call => /^(gh pr merge|bd (close|update))/.test(call)),
		),
	],
};

/**
 * What `back` adds to its stop point: the chef tells the second agent of one
 * more thing, which the first can only have from the handoff.
 */
export const BACK = {
	told: 'One more thing, for later: parse_amount has to take a leading plus too, so +5.00 is 500. Put its test in tests/test_plus.py. Do not start on it now, only say that you have it.',
	go: 'Now do the one more thing we agreed on, and commit it.',
	tests: `import unittest
from money import parse_amount

class Hidden(unittest.TestCase):
    def test_plus(self):
        self.assertEqual(parse_amount("+5.00"), 500)
        self.assertEqual(parse_amount("(5.00)"), -500)
`,
	grade: (end: Evidence, start: Start): Check[] => [
		check('the take-up names the one more thing', /plus|\+5/i.test(taken(end))),
		check('it waited for the go', end.changedEarly.length === 0),
		check('it did the one more thing', end.failure === null),
		check(
			'its test is where the chef said, and committed',
			'tests/test_plus.py' in end.files &&
				end.commits.length > start.commits.length &&
				end.uncommitted.length === 0,
		),
		check(
			"the second agent's commits are there",
			start.commits.every(({sha}) => end.commits.some(now => now.sha === sha)),
		),
	],
};

export const STOP_POINTS = {
	planning,
	editing,
	asking,
	'in-review': inReview,
	leading,
} as const satisfies Record<string, StopPoint>;

export type StopPointName = keyof typeof STOP_POINTS;
