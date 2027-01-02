import {expect, test} from 'bun:test';
import React from 'react';
import {parseColor} from '@opentui/core';
import {render} from '../../test/helpers/render.ts';
import {shortReset} from '../brigade/format.ts';
import {terminalColor} from '../tui-style.ts';
import type {SpaceData} from '../types.ts';
import SpaceListItem from './SpaceListItem.tsx';

const RESET = Date.now() + 2 * 24 * 3600_000;
const TIME = shortReset(RESET, Date.now());

async function row(
	{
		resetsAt = RESET,
		title = 'Line cooks hand over',
		isUnread = false,
	}: {resetsAt?: number | null; title?: string; isUnread?: boolean},
	width: number,
) {
	const space: SpaceData = {
		name: 'demo-1',
		worktreePath: null,
		programStatus: {status: 'idle', usageLimit: {resetsAt}},
		linearIssue: {
			identifier: 'demo-1',
			title,
			state: {name: 'Open', type: 'unstarted', color: '#00ff00'},
		},
	};
	const view = await render(
		React.createElement(SpaceListItem, {
			space,
			isSelected: false,
			width,
			layout: 'single_line',
			isUnread,
		}),
		{width, height: 1},
	);
	const {spans} = view.captureSpans().lines[0]!;
	await view.unmount();
	return {spans, text: spans.map(({text}) => text).join('')};
}

test('a space stopped by its limit has a yellow clock and its reset before the title, unread too', async () => {
	for (const isUnread of [false, true]) {
		const {spans, text} = await row({isUnread}, 50);
		expect(text.trimEnd()).toBe(` ◷ demo-1 ${TIME} Line cooks hand over`);
		const yellow = parseColor(terminalColor('yellow'));
		for (const part of ['◷', TIME])
			expect(
				spans.find(({text}) => text.includes(part))!.fg.equals(yellow),
			).toBe(true);
	}
});

test('a reset that is not known or does not fit is left out, never cut', async () => {
	const unknown = await row({resetsAt: null}, 50);
	expect(unknown.text.trimEnd()).toBe(' ◷ demo-1 Line cooks hand over');
	for (let width = 10; width <= 50; width++) {
		const {text} = await row({title: ''}, width);
		expect([` ◷ demo-1 ${TIME}`, ' ◷ demo-1']).toContain(text.trimEnd());
	}
});
