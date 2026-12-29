import type {LaunchBrigade} from '../../source/brigade/launch.ts';
import {rosterOf, type RosterAgent} from '../../source/brigade/roster.ts';
import {agentsReport as agentsSchema} from '../../source/brigade/schema.ts';
import type {PappardelleConfig} from '../../source/config.ts';
import {readConfigOnce, requireConfig} from '../../source/config-repository.ts';
import {agentsReport, READ_AT} from './brigade-reports.ts';
import {memoryConfigSource} from './memory-config-source.ts';

type ReportArgs = Parameters<typeof agentsReport>;

/** What brigade says of its agents, as the port gives it. */
export const brigadeAgents = (...given: ReportArgs) =>
	agentsSchema.parse(agentsReport(...given)).agents;

/** The roster of the fake brigade, as it is kept. */
export const rosterAgents = (...given: ReportArgs): RosterAgent[] =>
	rosterOf(brigadeAgents(...given));

/** The config a repo's file makes with brigade on and `agents` for its kept roster; null for one never read. */
export const rosterConfig = async (
	yaml: string,
	agents: RosterAgent[] | null = rosterAgents(),
	brigade = '/bin/brigade',
): Promise<PappardelleConfig> =>
	requireConfig(
		await readConfigOnce(
			memoryConfigSource({
				project: `version: 1\nbrigade: {enabled: true}\n${yaml}`,
				brigade: {kind: 'installed', path: brigade},
				roster: agents ? {kind: 'kept', agents} : {kind: 'none'},
			}),
		),
	);

/** Brigade as a launch finds it, with these agents; `refreshes` counts the times it was asked to read its quotas. */
export function answeringBrigade(
	agents = brigadeAgents(),
	refreshed = agents,
): LaunchBrigade & {refreshes: number} {
	const read = (from: typeof agents) => ({
		kind: 'read' as const,
		reading: {accounts: [], agents: from, refreshFailures: []},
	});
	const brigade = {
		refreshes: 0,
		read: async () => ({outcome: read(agents), open: 'yes' as const}),
		async refresh() {
			brigade.refreshes++;
			return read(refreshed);
		},
		now: () => READ_AT * 1000,
	};
	return brigade;
}
