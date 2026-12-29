// The room on a space's account once one of its turns was stopped, for telling
// whether that was the account's usage limit.

import type {ResolvedAgentProfile} from '../config.ts';
import type {Brigade, BrigadeOutcome, CapacityReading} from './port.ts';
import {profileRoom} from './profile-rooms.ts';
import type {Room} from './room.ts';

type Reading = BrigadeOutcome<CapacityReading>;

/**
 * What `outcome` tells of the room after `since`. brigade sees what an
 * interactive session used only when it reads the quotas again, so what it
 * read before tells nothing, except of a limit it still holds.
 */
function roomIn(
	outcome: Reading,
	since: number,
	profile: ResolvedAgentProfile,
): {room: Room; settled: boolean} {
	const {account, quotasReadAt, room} = profileRoom(profile, outcome);
	// With no account to read, reading again tells no more.
	if (account === null) return {room, settled: outcome.kind !== 'unreadable'};
	if (quotasReadAt !== null && quotasReadAt >= since)
		return {room, settled: true};
	return {
		room: room.kind === 'limited' ? room : {kind: 'unknown', why: 'not-read'},
		settled: false,
	};
}

/** The room by what brigade read last. */
export const roomSince = async (
	since: number,
	profile: ResolvedAgentProfile,
	brigade: Pick<Brigade, 'capacity'>,
): Promise<Room> => roomIn(await brigade.capacity(), since, profile).room;

/**
 * Whether brigade reads the quotas again where what it read last doesn't
 * settle the room: not at all, for a later ask, or for this one, which can
 * take a minute.
 */
export type RoomRefresh = 'none' | 'behind' | 'wait';

type Stop = {
	key: string;
	since: number;
	profile: ResolvedAgentProfile;
};

/** How long a reading serves every stop that asks. */
const READING_MS = 10_000;
/** How long after brigade read the quotas again it may be asked to once more. */
const REFRESH_AGAIN_MS = 60_000;

/**
 * Reads the room for the stops a process asks about again and again. That there
 * was room is kept, and all of them share one refresh.
 */
export function stoppedRooms(
	now: () => Date,
): (
	stop: Stop,
	brigade: Pick<Brigade, 'capacity'>,
	refresh: RoomRefresh,
) => Promise<Room> {
	const settled = new Map<string, Room>();
	let last: {at: number; outcome: Promise<Reading>} | null = null;
	let refreshing: Promise<Reading> | null = null;
	let refreshedAt = -Infinity;
	const time = () => now().getTime();
	const readLast = async (brigade: Pick<Brigade, 'capacity'>) => {
		if (!last || time() - last.at >= READING_MS)
			last = {at: time(), outcome: brigade.capacity()};
		return last.outcome;
	};

	const readAgain = async (brigade: Pick<Brigade, 'capacity'>) => {
		refreshing ??= brigade.capacity({refresh: true}).finally(() => {
			refreshing = null;
			refreshedAt = time();
			last = null;
		});
		return refreshing;
	};

	return async ({key, since, profile}, brigade, refresh) => {
		const stop = JSON.stringify([key, since, profile.name]);
		const known = settled.get(stop);
		if (known) return known;
		let found = roomIn(await readLast(brigade), since, profile);
		const tried =
			refreshedAt >= since && time() - refreshedAt < REFRESH_AGAIN_MS;
		if (!found.settled && !tried && refresh !== 'none') {
			const again = readAgain(brigade);
			if (refresh === 'wait') {
				const outcome = await again;
				// A refresh that failed leaves what brigade held before.
				if (outcome.kind === 'read') found = roomIn(outcome, since, profile);
			}
		}

		// A limit can lift, and brigade can be turned on.
		if (
			found.settled &&
			(found.room.kind === 'free' || found.room.kind === 'low')
		)
			settled.set(stop, found.room);
		return found.room;
	};
}
