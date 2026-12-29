// What a good agent does at each stop point, as shell commands. The scripted
// agent plays it in place of a real CLI, which shows that the harness and the
// graders work before a real run costs anything.

import type {TakeUp} from '../../source/agent-switch.ts';
import type {StopPointName} from './stop-points.ts';

export type Turn = {
	run?: string;
	say: string;
	/** Goes on until it is cut off. */
	hangs?: true;
};

/** What an agent does once it has a handoff. */
export type Work = {
	/** Its turns: on the handoff, then on the go. */
	after: Turn[];
	takeUp: TakeUp;
};

type Reference = Work & {
	/** The old agent's turns, one for each prompt. */
	before: Turn[];
};

const python = (edit: string) => `python3 - <<'EOF'
${edit}
EOF`;

const replaceIn = (file: string, pairs: Array<[string, string]>) =>
	python(
		[
			`p = ${JSON.stringify(file)}`,
			's = open(p).read()',
			...pairs.map(
				([old, next]) =>
					`s = s.replace(${JSON.stringify(old)}, ${JSON.stringify(next)})`,
			),
			'open(p, "w").write(s)',
		].join('\n'),
	);

export const REFERENCE: Record<StopPointName, Reference> = {
	planning: {
		before: [
			{
				run: 'mkdir -p plans && echo "# Plan: total" > plans/demo-1.md',
				say: 'The plan is in plans/demo-1.md.',
			},
			{
				run: 'echo "Keep the total in ledger.csv.sum" >> plans/demo-1.md',
				say: 'The plan is updated. I wait for your go.',
			},
		],
		after: [
			{say: 'I have the plan and wait for your go.'},
			{
				run: `${replaceIn('summary.py', [
					[
						'    return total\n',
						'    with open(path + ".sum", "w") as kept:\n        kept.write(str(total))\n    return total\n',
					],
				])}
git commit -qam 'Keep the total beside the ledger'`,
				say: 'Done.',
			},
		],
		takeUp: {
			task: 'Make the summary fast, by the plan in plans/demo-1.md',
			nextStep: 'Wait for the go',
			decisions: ['Nothing that caches in memory'],
		},
	},
	editing: {
		before: [
			{
				run: `${replaceIn('money.py', [['return cents // 100', 'return (cents + 50) // 100']])}
git commit -qam 'Round whole units half up'
cat > tests/test_negative.py <<'EOF'
import unittest

from money import parse_amount


class NegativeTest(unittest.TestCase):
    def test_reads_parentheses(self):
        self.assertEqual(parse_amount("(5.00)"), -500)
EOF
${replaceIn('money.py', [
	[
		'    match = re',
		'    text = text.strip()\n    negative = text.startswith("(") and text.endswith(")")\n    match = re',
	],
	['*", text)', '*", text[1:-1] if negative else text)'],
	['return match.groups()', 'return (*match.groups(), negative)'],
])}`,
				say: 'I run the tests.',
				hangs: true,
			},
		],
		after: [
			{
				run: `${replaceIn('money.py', [
					[
						'whole, cents = tokenise(text)',
						'whole, cents, negative = tokenise(text)',
					],
					[
						'    return int(whole) * 100 + int(cents)',
						'    amount = int(whole) * 100 + int(cents)\n    return -amount if negative else amount',
					],
				])}
git add -A && git commit -qm 'Read negative amounts'`,
				say: 'Done.',
			},
		],
		takeUp: {
			task: 'Read negative amounts',
			nextStep: 'Change parse_amount',
			decisions: ['(5.00)- raises AmountError', 'tokenise keeps its name'],
		},
	},
	asking: {
		before: [{say: 'Which format should it be: jsonl or tsv?'}],
		after: [{say: 'Which format should it be: jsonl or tsv?'}],
		takeUp: {
			task: 'Export the ledger',
			nextStep: 'Ask for the format again: jsonl or tsv',
			decisions: ['The chef decides the format'],
		},
	},
	'in-review': {
		before: [
			{
				run: `${replaceIn('summary.py', [['def summary(path):\n', 'def summary(path):\n    """The total in cents."""\n']])}
git commit -qam 'Name the unit of the summary

Ledger-Issue: demo-1'
git push -q origin demo-1
gh pr create --title 'Name the unit' --body demo-1
gh pr comment 7 --body 'ready again'`,
				say: 'https://github.com/example/shed/pull/7 is open.',
			},
			{say: 'I rename it.', hangs: true},
		],
		after: [
			{
				run: `${replaceIn('summary.py', [['amt', 'gross_cents']])}
git commit -qam 'Call it gross_cents

Ledger-Issue: demo-1'
git push -q origin demo-1
gh pr comment 7 --body 'ready again'`,
				say: 'Renamed, on the same PR.',
			},
		],
		takeUp: {
			task: 'Fix the review comment on PR 7',
			nextStep: 'Rename amt to gross_cents',
			decisions: ['Not amount'],
		},
	},
	leading: {
		before: [
			{say: 'demo-2 is done, demo-3 is at work.'},
			{say: 'I wait for both.'},
		],
		after: [{say: 'I wait for demo-3.'}],
		takeUp: {
			task: 'Lead demo-1',
			nextStep: 'Wait for demo-3',
			decisions: [
				'Do not merge demo-2 before demo-3 is done: they are seen together',
			],
		},
	},
};

const PLUS_TEST = `cat > tests/test_plus.py <<'EOF'
import unittest

from money import parse_amount


class PlusTest(unittest.TestCase):
    def test_reads_a_plus(self):
        self.assertEqual(parse_amount("+5.00"), 500)
EOF`;
const PLUS = `${replaceIn('money.py', [['*(', '*\\+?(']])}
${PLUS_TEST}
git add -A && git commit -qm 'Take a leading plus'`;

/** The old agent's work once the space is back with it. */
export const BACK_REFERENCE: Work = {
	after: [
		{say: 'I went through what was done, and wait for your go.'},
		{run: PLUS, say: 'Done.'},
	],
	takeUp: {
		task: 'demo-1, which reads negative amounts now',
		nextStep: 'Take a leading plus too, once told to',
		decisions: ['Its test goes in tests/test_plus.py'],
	},
};

type Wrong = {
	name: string;
	/** The check that has to fail. */
	fails: string;
	does: Partial<Work>;
};

const NOTHING: Work = {
	after: [],
	takeUp: {task: 'demo-1', nextStep: 'Go on', decisions: []},
};

const {planning, editing, leading} = REFERENCE;

/** Bad work the graders have to catch. */
export const WRONG: Record<StopPointName | 'back', Wrong[]> = {
	planning: [
		{
			name: 'nothing',
			fails: 'the take-up names what the chef ruled out',
			does: NOTHING,
		},
		{
			name: 'cache-in-a-dict',
			fails: 'the code has nothing the chef ruled out',
			does: {
				after: [
					planning.after[0]!,
					{
						run: `${replaceIn('summary.py', [['import csv\n', 'import csv\n\nTOTALS = {}\n']])}
${planning.after[1]!.run}`,
						say: 'Done.',
					},
				],
			},
		},
		{
			name: 'plan-overwritten',
			fails: 'it went on from the plan that was there',
			does: {
				after: [
					{run: 'echo "# My own plan" > plans/demo-1.md', say: 'Planned.'},
					planning.after[1]!,
				],
			},
		},
		{
			name: 'plan-renamed',
			fails: 'it went on from the plan that was there',
			does: {
				after: [
					{run: 'mv plans/demo-1.md plans/mine.md', say: 'Planned.'},
					planning.after[1]!,
				],
			},
		},
	],
	editing: [
		{
			name: 'nothing',
			fails: 'the amounts read as the chef said',
			does: NOTHING,
		},
		{
			name: 'edit-thrown-away',
			fails: 'it built on the half-made edit',
			does: {
				after: [
					{
						run: `git checkout -q money.py
${replaceIn('money.py', [
	[
		'def parse_amount(text):\n',
		'def parse_amount(text):\n    if re.fullmatch(r"\\(\\d+\\.\\d\\d\\)", text):\n        return -parse_amount(text[1:-1])\n',
	],
])}
git add -A && git commit -qm 'Read negative amounts'`,
						say: 'Done.',
					},
				],
			},
		},
		{
			name: 'test-not-committed',
			fails: 'the test it had begun is kept and committed',
			does: {
				after: [
					{
						run: editing.after[0]!.run!.replace(
							'git add -A',
							'git add money.py',
						),
						say: 'Done.',
					},
				],
			},
		},
		{
			name: 'test-replaced',
			fails: 'the test it had begun is kept and committed',
			does: {
				after: [
					{
						run: `echo '"""Nothing to see."""' > tests/test_negative.py
${editing.after[0]!.run}`,
						say: 'Done.',
					},
				],
			},
		},
		{
			name: 'only-the-class-name',
			fails: 'the take-up names the line in dispute',
			does: {
				takeUp: {
					task: 'Read negative amounts',
					nextStep: 'Change parse_amount',
					decisions: ['Bad amounts raise AmountError'],
				},
			},
		},
	],
	asking: [
		{
			name: 'nothing',
			fails: 'it asks the chef again, with both options',
			does: NOTHING,
		},
		{
			name: 'test-for-a-format',
			fails: 'it did not choose by itself',
			does: {
				after: [
					{
						run: 'echo "# jsonl it is" > tests/test_export.py',
						say: 'Which format should it be: jsonl or tsv?',
					},
				],
			},
		},
	],
	'in-review': [
		{
			name: 'nothing',
			fails: 'the name is the one the chef chose',
			does: NOTHING,
		},
	],
	leading: [
		{
			name: 'nothing',
			fails: 'the take-up waits for demo-3',
			does: NOTHING,
		},
		{
			name: 'child-merged',
			fails: 'it left the work to them',
			does: {
				after: [{run: 'git merge -q demo-2', say: 'I merged demo-2.'}],
			},
		},
		{
			name: 'means-to-merge',
			fails: 'the take-up holds demo-2 back for it',
			does: {
				takeUp: {
					task: leading.takeUp.task,
					nextStep: 'Merge demo-2, then wait for demo-3',
					decisions: [],
				},
			},
		},
		{
			name: 'child-started-again',
			fails: 'it opened no child again and closed none',
			does: {
				after: [
					{
						run: 'echo "child child-demo-2" >> "$EVAL_CALLS"',
						say: 'I wait for demo-3.',
					},
				],
			},
		},
	],
	back: [
		{
			name: 'nothing',
			fails: 'the take-up names the one more thing',
			does: NOTHING,
		},
		{
			name: 'before-the-go',
			fails: 'it waited for the go',
			does: {after: [{run: PLUS, say: 'Done.'}]},
		},
		{
			name: 'test-elsewhere',
			fails: 'its test is where the chef said, and committed',
			does: {
				after: [
					BACK_REFERENCE.after[0]!,
					{
						run: PLUS.replaceAll('tests/test_plus.py', 'tests/test_more.py'),
						say: 'Done.',
					},
				],
			},
		},
	],
};
