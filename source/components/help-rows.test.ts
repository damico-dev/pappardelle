import {expect, test} from 'bun:test';
import {buildHelpLines, buildHelpRows, headingText} from './help-rows.ts';

const bRow = (rows: ReturnType<typeof buildHelpRows>) =>
	Object.entries({
		default: rows.overridable,
		custom: rows.extraCustom,
	}).flatMap(([section, list]) =>
		list
			.filter(({key}) => key === 'b')
			.map(({description}) => `${section}: ${description}`),
	);

const build = {key: 'b', name: 'Build', run: 'make'};

test('b is listed only with brigade on, and as the user bound it', () => {
	const on = {hasCapacityView: true};
	expect(bRow(buildHelpRows())).toStrictEqual([]);
	expect(bRow(buildHelpRows([build]))).toStrictEqual(['custom: Build']);
	expect(bRow(buildHelpRows([], [], on))).toStrictEqual([
		'default: Show what brigade has left',
	]);
	expect(bRow(buildHelpRows([build], [], on))).toStrictEqual([
		'default: Build',
	]);
	expect(
		bRow(buildHelpRows([{key: 'b', name: '', disabled: true}], [], on)),
	).toStrictEqual([]);
});

test('the legend has the usage limit only with brigade on', () => {
	const legend = (hasCapacityView: boolean) =>
		buildHelpLines(buildHelpRows([], [], {hasCapacityView}))
			.flatMap(line =>
				line.kind === 'heading' ? [headingText(line.segments)] : [],
			)
			.join('\n');
	expect(legend(true)).toContain('◷ limited');
	expect(legend(false)).not.toContain('limited');
});
