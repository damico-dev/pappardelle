import {expect, test} from 'bun:test';
import {capacityOf, REPORTS} from '../../test/helpers/brigade-accounts.ts';
import {READ_AT} from '../../test/helpers/brigade-reports.ts';
import {render} from '../../test/helpers/render.ts';
import {memoryTuiServices} from '../../test/helpers/tui-services.ts';
import type {Capacity, CapacityFeed} from '../brigade/capacity-feed.ts';
import {TuiServicesProvider} from '../tui-services.tsx';
import CapacityView from './CapacityView.tsx';

async function open(first: Capacity) {
	const listeners = new Set<() => void>();
	let current = first;
	const seen = {refreshes: 0, followers: 0, closed: 0};
	const feed: CapacityFeed = {
		current: () => current,
		now: () => READ_AT * 1000,
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		followRuns() {
			seen.followers++;
			return () => {
				seen.followers--;
			};
		},
		async refresh() {
			seen.refreshes++;
		},
		close() {},
	};
	const view = await render(
		<TuiServicesProvider services={{...memoryTuiServices(), capacity: feed}}>
			<CapacityView width={76} height={12} onClose={() => seen.closed++} />
		</TuiServicesProvider>,
		{width: 76, height: 12},
	);
	return {
		view,
		seen,
		async change(next: Capacity) {
			current = next;
			for (const listener of listeners) listener();
			await view.renderOnce();
		},
	};
}

test('r refreshes, j scrolls and b closes, and the runs are followed only while it is open', async () => {
	const {view, seen, change} = await open(capacityOf(REPORTS.free));
	expect(seen.followers).toBe(1);
	expect(view.lastFrame()).toContain('claude');
	await view.stdin.write('r');
	expect(seen.refreshes).toBe(1);
	await change(capacityOf(REPORTS.free, {refreshing: true}));
	expect(view.lastFrame()).toContain('refreshing…');
	await view.stdin.write('jjjj');
	expect(view.lastFrame()).not.toContain('claude  ');
	await view.stdin.write('b');
	expect(seen.closed).toBe(1);
	await view.unmount();
	expect(seen.followers).toBe(0);
});

test('it closes when brigade is turned off', async () => {
	const {view, seen, change} = await open(capacityOf(REPORTS.free));
	await change({kind: 'off'});
	expect(seen.closed).toBe(1);
	await view.unmount();
});
