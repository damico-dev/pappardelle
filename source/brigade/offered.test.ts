import {expect, test} from 'bun:test';
import {secondClaudeAccount} from '../../test/helpers/brigade-reports.ts';
import {
	answeringBrigade,
	brigadeAgents,
	rosterAgents,
	rosterConfig,
} from '../../test/helpers/roster.ts';
import {listRosterAgents} from '../config.ts';
import {offeredAgents} from './offered.ts';

test('the room offered is that of the accounts a launch can choose from', async () => {
	const limited = {state: 'limited', limit: {since: 0, until: 1}};
	const {outcome} = await answeringBrigade(
		brigadeAgents({opus: limited}, {opus: [secondClaudeAccount]}),
	).read();
	const room = (agents = rosterAgents()) =>
		offeredAgents(agents, outcome).find(({name}) => name === 'opus')?.room.kind;
	expect(room()).toBe('limited');
	expect(room(rosterAgents({}, {opus: [secondClaudeAccount]}))).not.toBe(
		'limited',
	);
});

test("an agent whose name is the config's own profile for something else is not offered", async () => {
	const names = async (profile: string) =>
		listRosterAgents(
			await rosterConfig(`profiles: {}
agent_profiles:
  opus: ${profile}
`),
		).map(({name}) => name);
	expect(await names('{command: claude, model: opus}')).toContain('opus');
	const own = await names('{command: aider}');
	expect(own).not.toContain('opus');
	expect(own).toContain('sol');
});
