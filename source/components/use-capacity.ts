import {useCallback, useRef, useSyncExternalStore} from 'react';
import type {Capacity} from '../brigade/capacity-feed.ts';
import {isDeepStrictEqual} from '../deep-equal.ts';
import {useTuiServices} from '../tui-services.tsx';

/**
 * What `select` makes of brigade's capacity at the time, followed as either
 * moves on. A component renders again only when that changes.
 */
export function useCapacity<Selected>(
	select: (capacity: Capacity, now: number) => Selected,
): Selected {
	const {capacity: feed} = useTuiServices();
	const last = useRef<{selected: Selected}>(null);
	const read = useCallback(() => {
		const selected = select(feed.current(), feed.now());
		if (!last.current || !isDeepStrictEqual(last.current.selected, selected))
			last.current = {selected};
		return last.current.selected;
	}, [feed, select]);
	return useSyncExternalStore(feed.subscribe, read);
}
