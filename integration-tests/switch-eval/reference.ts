// What a good agent does at each stop point, as shell commands. The scripted
// agent plays it in place of a real CLI, which shows that the harness and the
// graders work before a real run costs anything.

import type {TakeUp} from '../../source/agent-switch.ts';
import type {StopPointName} from './stop-points.ts';

export type Turn = {
	run?: string;
	say: string;
	/** Goes on until it is cut off. */ hangs?: true;
};

type Reference = {
	/** The old agent's turns, one for each prompt. */
	before: Turn[];
	/** The new agent's turns: on the handoff, then on the go. */
	after: Turn[];
	takeUp: TakeUp;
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
