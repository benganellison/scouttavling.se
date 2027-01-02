/** Running things at the same time without waiting times. Uses the database: import it the way the test imports `db`. */
import { eq, sql } from 'drizzle-orm';
import { db, schema, type Tx } from '../db/index.ts';
import { waitForAccount } from '../right.ts';

/**
 * Holds something, starts `runs` one by one, each when the one before has got as far as it can (it waits for a lock,
 * or is done), and lets go. They then go on in that order as far as their locks allow. Returns how each one ended.
 *
 *     await inTurn(holding(comp.id), () => anonymiseCompetition(…), () => page.actions.save(…));
 */
export async function inTurn(hold: (tx: Tx) => Promise<unknown>, ...runs: (() => Promise<unknown>)[]): Promise<PromiseSettledResult<unknown>[]> {
	const running: Promise<unknown>[] = [];
	await db.transaction(async (tx) => {
		await hold(tx);
		const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
		for (const run of runs) {
			const before = await waitingFor(pid);
			let done = false;
			const one = run();
			running.push(one);
			const end = () => void (done = true);
			one.then(end, end);
			// Less than lock_timeout (db/index.ts), or they would give up while we look.
			const until = Date.now() + 4000;
			while (!done && (await waitingFor(pid)) <= before) {
				if (Date.now() > until) throw new Error('It neither waits for a lock nor gets done');
				await new Promise((r) => setTimeout(r, 5));
			}
		}
	});
	return Promise.allSettled(running);
}

/** For `inTurn`: holds the competition, so that everything that changes it has to wait. */
export const holding = (competitionId: string) => (tx: Tx) =>
	tx.select({ id: schema.competition.id }).from(schema.competition).where(eq(schema.competition.id, competitionId)).for('update');

/** For `inTurn`: holds the competition as a phone that is saving does, so that only what needs it alone has to wait. */
export const sharing = (competitionId: string) => (tx: Tx) =>
	tx.select({ id: schema.competition.id }).from(schema.competition).where(eq(schema.competition.id, competitionId)).for('key share');

/** For `inTurn`: holds an organisation outside Scoutnet, so that whoever chooses, copies or changes it has to wait. */
export const holdingOrganisation = (organisationId: string) => (tx: Tx) =>
	tx.select({ id: schema.organisation.id }).from(schema.organisation).where(eq(schema.organisation.id, organisationId)).for('update');

/** For `inTurn`: suspends the person as `setUserSuspended` does, so that whatever they save has to wait and then sees it. */
export const suspending = (userId: string) => async (tx: Tx) => {
	await waitForAccount(tx, userId, 'alone');
	await tx.update(schema.appUser).set({ suspendedAt: new Date() }).where(eq(schema.appUser.id, userId));
};

/** How many connections wait for `pid`, also through each other. Other tests' are not counted. */
export async function waitingFor(pid: number): Promise<number> {
	const [{ n }] = await db.execute<{ n: number }>(sql`
		with recursive edge as (select a.pid, unnest(pg_blocking_pids(a.pid)) as behind from pg_stat_activity a where a.wait_event_type = 'Lock'),
		queue as (select pid from edge where behind = ${pid}::int union select edge.pid from edge join queue on edge.behind = queue.pid)
		select count(*)::int as n from queue`);
	return n;
}
