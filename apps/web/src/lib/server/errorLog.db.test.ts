/** What the log line of a request holds when the database refuses it: real errors, through handleError. Reads only. */
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined, DEV_LOGIN: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('the log line of a failed request (database)', async () => {
	const { db, schema, closeDb } = await import('./db/index.ts');
	const { handleError } = await import('../../hooks.server.ts');

	afterEach(() => {
		vi.restoreAllMocks();
	});
	afterAll(async () => {
		await closeDb();
	});

	const TYPED = 'Påhittad';

	async function lineOf(query: PromiseLike<unknown>) {
		const error = await Promise.resolve(query).then(
			() => expect.fail('the database accepted it'),
			(e: unknown) => e
		);
		const write = vi.spyOn(console, 'error').mockImplementation(() => {});
		const event = { route: { id: '/admin/[slug]/patrols' }, request: { method: 'POST' } };
		const shown = await handleError({ error, event, kind: 'unknown' } as unknown as Parameters<typeof handleError>[0]);
		expect(write).toHaveBeenCalledOnce();
		const text = String(write.mock.calls[0][0]);
		const line = JSON.parse(text);
		expect(line).toMatchObject({ level: 'error', where: 'request', route: '/admin/[slug]/patrols', method: 'POST', error: 'DrizzleQueryError' });
		expect(shown).toEqual({ message: expect.stringContaining(line.id) });
		return { text, line };
	}

	it('text where the database wants an id: the code, the routine and which parameter', async () => {
		const { text, line } = await lineOf(db.select().from(schema.patrol).where(eq(schema.patrol.id, TYPED)));
		expect(line.cause).toMatchObject({ error: 'PostgresError', code: '22P02', routine: 'string_to_uuid', parameter: 1 });
		expect(line.query).toContain('"id" = $1');
		expect(text).not.toContain(TYPED);
	});

	it('a number too large for the column', async () => {
		const { text, line } = await lineOf(db.select().from(schema.patrol).where(eq(schema.patrol.number, 987654321987)));
		expect(line.cause).toMatchObject({ code: '22003', parameter: 1 });
		expect(text).not.toContain('987654321987');
	});

	it('something that exists already: the constraint and the table', async () => {
		const { text, line } = await lineOf(
			db.transaction(async (tx) => {
				await tx.execute(sql`create temp table probe (name text constraint probe_name unique) on commit drop`);
				await tx.execute(sql`insert into probe values (${TYPED})`);
				await tx.execute(sql`insert into probe values (${TYPED})`);
			})
		);
		expect(line.cause).toMatchObject({ code: '23505', constraint: 'probe_name', table: 'probe' });
		expect(text).not.toContain(TYPED);
	});

	it('an empty required field: the column', async () => {
		const { text, line } = await lineOf(
			db.transaction(async (tx) => {
				await tx.execute(sql`create temp table probe (name text, must text not null) on commit drop`);
				await tx.execute(sql`insert into probe values (${TYPED}, null)`);
			})
		);
		expect(line.cause).toMatchObject({ code: '23502', table: 'probe', column: 'must' });
		expect(text).not.toContain(TYPED);
	});
});
