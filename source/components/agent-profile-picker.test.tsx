import {test, expect} from 'bun:test';
import {render} from '../../test/helpers/render.ts';
import {agentProfileRequest, rosterChoices} from '../agent-profile-picker.ts';
import AgentProfilePicker from './AgentProfilePicker.tsx';

async function rowsAt(width: number) {
	const view = await render(
		<AgentProfilePicker
			request={agentProfileRequest(
				[{name: 'antigravity-neon-high', source: 'home config'}],
				'',
				undefined,
			)}
			availableHeight={10}
			onChoose={() => {}}
			onCancel={() => {}}
		/>,
		{width, height: 10},
	);
	// The first frame measures the rows, the next cuts them to fit.
	await view.renderOnce();
	const frame = view.lastFrame();
	await view.unmount();
	return frame.split('\n');
}

test('a roster agent is chosen at the effort the arrows left it on, with its room beside it', async () => {
	const chosen: string[] = [];
	const {promise, resolve} =
		Promise.withResolvers<ReadonlyMap<string, string>>();
	const view = await render(
		<AgentProfilePicker
			request={agentProfileRequest(
				rosterChoices([
					{
						name: 'opus',
						agentClass: 'standard',
						bestFor: 'code',
						efforts: ['low', 'high'],
					},
				]),
				'',
				'opus:low',
				promise,
			)}
			availableHeight={10}
			onChoose={name => chosen.push(name)}
			onCancel={() => {}}
		/>,
		{width: 80, height: 10},
	);
	const row = () =>
		view
			.lastFrame()
			.split('\n')
			.find(line => line.includes('❯'));
	expect(row()).toContain('opus:low');
	resolve(new Map([['opus', 'free']]));
	await promise;
	await view.stdin.write('\u001B[C');
	await view.renderOnce();
	expect(row()).toMatch(/opus:high\s+free\s+· standard · code/);
	await view.stdin.write('\r');
	expect(chosen).toStrictEqual(['opus:high']);
	await view.unmount();
});

test('a source that does not fit ends in an ellipsis', async () => {
	const rows = await rowsAt(50);
	expect(rows.find(line => line.includes('❯'))).toBe(
		"│ ❯ profile's agent (default) whichever the iss… │",
	);
});

test('sources that fit line up in one column', async () => {
	const rows = await rowsAt(70);
	const column = (text: string) =>
		rows.find(line => line.includes(text))!.indexOf(text);
	expect(column("whichever the issue's profile uses")).toBe(
		column('home config'),
	);
});
