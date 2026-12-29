// The room on a space's account once one of its turns was stopped, for telling
// whether that was the account's usage limit.

import type {ResolvedAgentProfile} from '../config.ts';
import type {Brigade} from './port.ts';
import {profileRoom} from './profile-match.ts';
import type {Room} from './room.ts';

/**
 * brigade sees what an interactive session used only when it reads the quotas
 * again, so a reading from before `since` is refreshed first.
 */
export async function roomSince(
	since: number,
	profile: ResolvedAgentProfile,
	brigade: Pick<Brigade, 'capacity'>,
	{refresh = true} = {},
): Promise<Room> {
	const last = profileRoom(profile, await brigade.capacity());
	// No account to read again.
	if (last.account === null) return last.room;
	const isNew = (readAt: number | null) => readAt !== null && readAt >= since;
	if (isNew(last.quotasReadAt)) return last.room;
	const read = refresh
		? profileRoom(profile, await brigade.capacity({refresh: true}))
		: last;
	// The account was not read again: room it had before the stop tells
	// nothing, while a limit brigade still holds does.
	return read.room.kind === 'limited' || isNew(read.quotasReadAt)
		? read.room
		: {kind: 'unknown', why: 'not-read'};
}
