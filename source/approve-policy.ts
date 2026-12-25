// Which permission prompts an agent may approve in another space without a
// person. A command that stays inside the space (its worktree, the temp
// directories, isolated tmux sockets, local git) passes these rules and goes
// on to the model check; a short list of hard stops never does, and is held
// for the chef. Anything this can't read plainly is held too, since a hold
// only costs the chef a look.

import {
	hold,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-rules.ts';
import {checkTree} from './approve-tree.ts';

export {
	placeOf,
	type ApprovalPolicy,
	type ApprovalVerdict,
} from './approve-rules.ts';

/**
 * `startDir` is where the command runs, the worktree unless given: Codex's
 * shell tool takes a directory per call that its prompt doesn't show.
 */
export async function checkApproval(
	command: string,
	policy: ApprovalPolicy,
	{startDir = policy.worktree}: {startDir?: string | null} = {},
): Promise<ApprovalVerdict> {
	// An empty box or a layout the screen parser doesn't know reads as no
	// command, and the model check has nothing to judge either.
	if (command.trim() === '') return hold('no command to read');
	return checkTree(command, policy, {
		cwd: startDir === null ? null : [startDir],
	});
}
