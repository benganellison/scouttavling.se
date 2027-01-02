/** The public results stream against the database. All data is invented and removed afterwards. */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import { databaseReady, databaseUrl } from '#lib/server/testing/dbTestEnv.ts';
import { pageEvent } from '#lib/server/testing/pageEvent.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost' }));
vi.mock('$app/env', () => ({ dev: true }));
vi.mock('#lib/server/results.ts', { spy: true });

describe.skipIf(!ok)('public results stream (database)', async () => {
	const { db, schema, closeDb } = await import('#lib/server/db/index.ts');
	const { inCompetition, recordChange } = await import('#lib/server/inCompetition.ts');
	const { withoutAccount } = await import('#lib/server/right.ts');
	const { getResults } = await import('#lib/server/results.ts');
	const { hub } = await import('#lib/server/sse.ts');
	const { GET } = await import('./+server.ts');
	const slug = `results-stream-${randomBytes(4).toString('hex')}`;
	let compId = '';

	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
	});
	afterAll(async () => {
		if (compId) await db.delete(schema.competition).where(eq(schema.competition.id, compId));
		await hub.close();
		await closeDb();
	});

	beforeAll(async () => {
		const [comp] = await db
			.insert(schema.competition)
			.values({ slug, name: 'Testtävling', startDate: '2027-05-15', endDate: '2027-05-15', status: 'live', patrolCodeKey: 'k', publicResults: true })
			.returning();
		compId = comp.id;
	});
	const change = () => inCompetition(withoutAccount(compId), async (c) => recordChange(c, 'score'));

	async function pass(ms: number) {
		await vi.advanceTimersByTimeAsync(ms);
		await db.execute(sql`select pg_sleep(0.2)`);
	}

	async function viewer() {
		const response: Response = await GET(pageEvent({ slug, userId: null }));
		const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
		const received = { text: '', close: () => reader.cancel() };
		void (async () => {
			for (let part = await reader.read(); !part.done; part = await reader.read()) received.text += part.value;
		})();
		return received;
	}

	it('sends the results to every open stream, without another change, when they could not be computed before', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const builds = vi.mocked(getResults).mockRejectedValue(new RangeError('boom'));
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true });
		const viewers = [await viewer(), await viewer(), await viewer()];

		await change();
		await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
		expect(JSON.parse(log.mock.calls[0][0])).toMatchObject({ level: 'error', where: 'live: public results', error: 'RangeError' });

		await pass(20_000);
		viewers.push(await viewer());
		const delivered = vi.fn();
		const unsubscribe = hub.subscribe(compId, { cursor: 1, deliver: delivered });
		await change();
		await vi.waitFor(() => expect(delivered).toHaveBeenCalled());
		unsubscribe();
		await pass(1000);
		expect(builds).toHaveBeenCalledOnce();

		await pass(9000);
		await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
		expect(builds).toHaveBeenCalledTimes(2);

		const closed = viewers.pop()!;
		await closed.close();
		builds.mockReset();
		await vi.advanceTimersByTimeAsync(30_000);
		await vi.waitFor(() => viewers.forEach(({ text }) => expect(text.match(/event: results/g)).toHaveLength(1)));
		expect(log).toHaveBeenCalledTimes(2);
		expect(viewers.map(({ text }) => text).join()).not.toContain('event: closed');
		expect(closed.text).not.toContain('event: results');
		await Promise.all(viewers.map((v) => v.close()));
	}, 20_000);

	it('stops trying when every stream is closed', async () => {
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		const builds = vi.mocked(getResults).mockRejectedValue(new RangeError('boom'));
		vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'], shouldAdvanceTime: true, now: Date.now() + 600_000 });
		const waiting = await viewer();
		await change();
		await vi.waitFor(() => expect(log).toHaveBeenCalledOnce());
		await waiting.close();

		let refuse = (_: Error) => {};
		builds.mockReturnValueOnce(new Promise((_, reject) => (refuse = reject)));
		await pass(60_000);
		expect(builds).toHaveBeenCalledOnce();
		const closedMeanwhile = await viewer();
		await change();
		await vi.waitFor(() => expect(builds).toHaveBeenCalledTimes(2));
		await closedMeanwhile.close();
		refuse(new RangeError('boom'));
		await vi.waitFor(() => expect(log).toHaveBeenCalledTimes(2));
		await pass(300_000);
		expect(builds).toHaveBeenCalledTimes(2);
	}, 20_000);
});
