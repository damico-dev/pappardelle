// Agent switches as rows, and the handoff pages the new agent read. The rows
// stay: a later switch builds its handoff from the whole chain.

import type {
	AgentSwitch,
	AgentSwitchDao,
	SwitchBegin,
	SwitchOutcome,
	SwitchPhase,
	TakeUp,
} from './agent-switch.ts';
import {createLogger} from './logger.ts';
import {processStarted} from './process-tree.ts';
import {onStateDbChange} from './state-db-watch.ts';
import {GuardedReads, type StateDb} from './state-db.ts';

const log = createLogger('agent-switch');

/** How long a switch whose runner has not reported yet counts as under way. */
const RUNNER_START_MS = 30_000;

type SwitchRow = {
	id: string;
	key: string;
	from_side: string;
	to_side: string;
	requested_by: string | null;
	note: string | null;
	interrupt: number;
	reopen: number;
	started_at: string;
	runner: string | null;
	phase: string;
	outcome: string | null;
	take_up: string | null;
};

const parsed = (row: SwitchRow): AgentSwitch => ({
	id: row.id,
	key: row.key,
	from: JSON.parse(row.from_side) as AgentSwitch['from'],
	to: JSON.parse(row.to_side) as AgentSwitch['to'],
	requestedBy: row.requested_by,
	note: row.note,
	interrupt: row.interrupt === 1,
	reopen: row.reopen === 1,
	startedAt: row.started_at,
	runner: JSON.parse(row.runner ?? 'null') as AgentSwitch['runner'],
	phase: row.phase as SwitchPhase,
	outcome: JSON.parse(row.outcome ?? 'null') as SwitchOutcome | null,
	takeUp: JSON.parse(row.take_up ?? 'null') as TakeUp | null,
});

async function runnerLives(
	{runner, startedAt}: AgentSwitch,
	now: number,
): Promise<boolean> {
	return runner === null
		? now - Date.parse(startedAt) < RUNNER_START_MS
		: (await processStarted(runner.pid)) === runner.started;
}

export class SqliteAgentSwitchDao implements AgentSwitchDao {
	private readonly reading = new GuardedReads(log, 'agent switches');

	constructor(
		private readonly openDb: () => StateDb,
		private readonly dbPath: string,
		private readonly repo: string,
		private readonly clock: () => Date = () => new Date(),
	) {}

	async begin(request: AgentSwitch): Promise<SwitchBegin> {
		const found = this.open(request.key);
		const dead =
			found && !(await runnerLives(found, this.clock().getTime()))
				? found.id
				: null;
		return this.openDb().write((): SwitchBegin => {
			// Read again: another request may have begun one meanwhile.
			const open = this.open(request.key);
			if (open && open.id !== dead) return {kind: 'under-way', id: open.id};
			if (open)
				this.set(
					open.id,
					'outcome',
					JSON.stringify({
						kind: 'stopped',
						reason: 'the process that carried it out ended',
					} satisfies SwitchOutcome),
				);
			this.openDb()
				.db.query(
					`INSERT INTO agent_switches (
						repo, id, key, from_side, to_side, requested_by, note, interrupt,
						reopen, started_at, phase
					) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(
					this.repo,
					request.id,
					request.key,
					JSON.stringify(request.from),
					JSON.stringify(request.to),
					request.requestedBy,
					request.note,
					request.interrupt ? 1 : 0,
					request.reopen ? 1 : 0,
					request.startedAt,
					request.phase,
				);
			return {kind: 'begun'};
		});
	}

	get(id: string): AgentSwitch | null {
		return this.reading.or(null, () => {
			const row = this.openDb()
				.db.query<
					SwitchRow,
					[string, string]
				>('SELECT * FROM agent_switches WHERE repo = ? AND id = ?')
				.get(this.repo, id);
			return row && parsed(row);
		});
	}

	async underWay(key: string): Promise<AgentSwitch | null> {
		return this.unfinished(key, true);
	}

	async cutOff(key: string): Promise<AgentSwitch | null> {
		return this.unfinished(key, false);
	}

	list(key: string): AgentSwitch[] {
		return this.reading.or([], () =>
			this.openDb()
				.db.query<SwitchRow, [string, string]>(
					'SELECT * FROM agent_switches WHERE repo = ? AND key = ? ORDER BY rowid',
				)
				.all(this.repo, key)
				.map(row => parsed(row)),
		);
	}

	async update(
		id: string,
		patch: Partial<Pick<AgentSwitch, 'phase' | 'runner' | 'startedAt'>>,
	): Promise<void> {
		await this.openDb().write(() => {
			const {phase, runner, startedAt} = patch;
			if (phase !== undefined) this.set(id, 'phase', phase);
			if (runner !== undefined) this.set(id, 'runner', JSON.stringify(runner));
			if (startedAt !== undefined) this.set(id, 'started_at', startedAt);
		});
	}

	async finish(id: string, outcome: SwitchOutcome): Promise<void> {
		await this.openDb().write(() => {
			if (this.get(id)?.outcome === null)
				this.set(id, 'outcome', JSON.stringify(outcome));
		});
	}

	watchStarted(listener: (key: string) => void): () => void {
		const latest = () =>
			this.reading.or(
				null,
				() =>
					new Map(
						this.openDb()
							.db.query<{key: string; at: string; settled: number}, [string]>(
								`SELECT key, id || ' ' || phase || ' ' || (outcome IS NULL) AS at,
									phase = 'awaiting' OR outcome IS NOT NULL AS settled
								FROM agent_switches WHERE rowid IN
									(SELECT MAX(rowid) FROM agent_switches WHERE repo = ? GROUP BY key)`,
							)
							.all(this.repo)
							.map(row => [row.key, row]),
					),
			);
		let seen = latest();
		return onStateDbChange(this.dbPath, () => {
			const now = latest();
			if (!now) return;
			const before = seen;
			seen = now;
			// What it finds first was settled before the watch began.
			if (!before) return;
			for (const [key, {at, settled}] of now)
				if (settled && before.get(key)?.at !== at) listener(key);
		});
	}

	async clear(key: string): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query(
					`DELETE FROM handoff_reads WHERE repo = ? AND switch_id IN
						(SELECT id FROM agent_switches WHERE repo = ? AND key = ?)`,
				)
				.run(this.repo, this.repo, key);
			this.openDb()
				.db.query('DELETE FROM agent_switches WHERE repo = ? AND key = ?')
				.run(this.repo, key);
		});
	}

	async clearReads(id: string): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query('DELETE FROM handoff_reads WHERE repo = ? AND switch_id = ?')
				.run(this.repo, id);
		});
	}

	async recordRead(id: string, part: string, page: number): Promise<void> {
		await this.openDb().write(() => {
			this.openDb()
				.db.query(
					`INSERT INTO handoff_reads (repo, switch_id, part, page)
					VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING`,
				)
				.run(this.repo, id, part, page);
		});
	}

	reads(id: string, part: string): ReadonlySet<number> {
		return this.reading.or(
			new Set<number>(),
			() =>
				new Set(
					this.openDb()
						.db.query<{page: number}, [string, string, string]>(
							`SELECT page FROM handoff_reads
							WHERE repo = ? AND switch_id = ? AND part = ?`,
						)
						.all(this.repo, id, part)
						.map(({page}) => page),
				),
		);
	}

	async accept(id: string, takeUp: TakeUp): Promise<boolean> {
		return this.openDb().write(() => {
			const row = this.get(id);
			if (row?.outcome !== null) return false;
			if (row.phase !== 'starting' && row.phase !== 'awaiting') return false;
			this.set(id, 'take_up', JSON.stringify(takeUp));
			return true;
		});
	}

	async giveUp(id: string): Promise<boolean> {
		return this.openDb().write(() => {
			if (this.get(id)?.takeUp) return false;
			this.set(id, 'phase', 'ending');
			return true;
		});
	}

	private async unfinished(
		key: string,
		live: boolean,
	): Promise<AgentSwitch | null> {
		const open = this.reading.or(null, () => this.open(key));
		return open && (await runnerLives(open, this.clock().getTime())) === live
			? open
			: null;
	}

	private open(key: string): AgentSwitch | null {
		const row = this.openDb()
			.db.query<SwitchRow, [string, string]>(
				`SELECT * FROM agent_switches
				WHERE repo = ? AND key = ? AND outcome IS NULL
				ORDER BY rowid DESC LIMIT 1`,
			)
			.get(this.repo, key);
		return row && parsed(row);
	}

	private set(
		id: string,
		column: 'outcome' | 'phase' | 'runner' | 'started_at' | 'take_up',
		value: string,
	): void {
		this.openDb()
			.db.query(
				`UPDATE agent_switches SET ${column} = ? WHERE repo = ? AND id = ?`,
			)
			.run(value, this.repo, id);
	}
}
