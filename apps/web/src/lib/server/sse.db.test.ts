/** Where a live stream starts. All data is invented and removed afterwards. */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomBytes } from 'node:crypto';
import { eq } from 'drizzle-orm';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';
import { pageEvent } from './testing/pageEvent.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost' }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('a live stream (database)', async () => {
	const { db, schema, closeDb } = await import('./db/index.ts');
	const { inCompetition, recordChange } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { hub } = await import('./sse.ts');
	const { GET } = await import('../../routes/api/v1/live/[slug]/results/+server.ts');
	const slug = `stream-start-${randomBytes(4).toString('hex')}`;
	const LATEST = 3;

	beforeAll(async () => {
		const [comp] = await db
			.insert(schema.competition)
			.values({ slug, name: 'Testtävling', startDate: '2027-05-15', endDate: '2027-05-15', status: 'live', patrolCodeKey: 'k', publicResults: true })
			.returning();
		for (let i = 0; i < LATEST; i++) await inCompetition(withoutAccount(comp.id), async (c) => recordChange(c, 'score'));
	});

	afterAll(async () => {
		await db.delete(schema.competition).where(eq(schema.competition.slug, slug));
		await hub.close();
		await closeDb();
	});

	async function startOf({ since, lastEventId }: { since?: string; lastEventId?: string }) {
		const event = pageEvent({ slug, userId: null, search: since === undefined ? '' : `?since=${encodeURIComponent(since)}` });
		if (lastEventId !== undefined) event.request.headers.set('last-event-id', lastEventId);
		const response: Response = await GET(event);
		const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
		const { value } = await reader.read();
		await reader.cancel();
		return Number(/^: cursor (.+)$/m.exec(value!)?.[1]);
	}

	it('starts from the whole number that it is given', async () => {
		expect(await startOf({ since: '0' })).toBe(0);
		expect(await startOf({ since: '2' })).toBe(2);
		expect(await startOf({ lastEventId: '1' })).toBe(1);
		expect(await startOf({ since: '2', lastEventId: '1' })).toBe(1);
	});

	it.each(['', ' ', '0.5', '-1', '1e0', '1e23', '0x1', '9007199254740993', 'Infinity', 'abc'])(
		'starts from the latest change when it is given %j',
		async (given) => {
			expect(await startOf({ since: given })).toBe(LATEST);
			expect(await startOf({ lastEventId: given })).toBe(LATEST);
		}
	);

	it('starts from the latest change when it is given nothing', async () => {
		expect(await startOf({})).toBe(LATEST);
	});
});
