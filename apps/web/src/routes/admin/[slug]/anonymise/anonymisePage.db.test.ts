/**
 * Integration test against the dev/CI database: the confirmation page for "Ta bort personuppgifter" counts
 * what is about to go, also what was removed before. All data is invented and removed afterwards.
 */
import { afterAll, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from '#lib/server/testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost' }));
vi.mock('$app/env', () => ({ dev: true }));

it.skipIf(!ok)('counts people, contacts and what was removed before', async () => {
	const { db, schema } = await import('#lib/server/db/index.ts');
	const { inCompetition } = await import('#lib/server/inCompetition.ts');
	const { withoutAccount } = await import('#lib/server/right.ts');
	const { createPatrol, removePatrol, updatePatrol } = await import('#lib/server/patrols.ts');
	const { load } = await import('./+page.server.ts');
	const { eq } = await import('drizzle-orm');
	const slug = `anon-page-${crypto.randomUUID().slice(0, 8)}`;
	const [user] = await db
		.insert(schema.appUser)
		.values({ memberNo: `t-${slug}`, name: 'Ägare Påhittad' })
		.returning();
	const [comp] = await db
		.insert(schema.competition)
		.values({ slug, name: 'Sidtest', startDate: '2026-05-16', endDate: '2026-05-16', status: 'closed', patrolCodeKey: 'k' })
		.returning();
	afterAll(async () => {
		await db.delete(schema.competition).where(eq(schema.competition.id, comp.id));
		await db.delete(schema.appUser).where(eq(schema.appUser.id, user.id));
	});
	await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: user.id, role: 'owner' });
	const event = { params: { slug }, request: new Request('http://localhost/'), locals: { user: { id: user.id } } };
	const counts = async () => ((await load(event as never)) as { counts: Record<string, number> }).counts;
	const by = { via: 'organiser' as const, userId: user.id };
	const scouts = (...names: string[]) => names.map((firstName) => ({ firstName, lastName: 'Påhittad' }));

	const kept = await inCompetition(
		withoutAccount(comp.id),
		(c) => createPatrol(c, { name: 'Ekorrarna', contactPhone: '070-1', members: scouts('Alva', 'Bo') }, by),
		{
			lock: 'edit'
		}
	);
	await inCompetition(withoutAccount(comp.id), (c) => createPatrol(c, { name: 'Utan kontakt' }, by), { lock: 'edit' });
	expect(await counts()).toMatchObject({ contacts: 1, members: 2, removedPatrols: 0, removedMembers: 0 });

	const gone = await inCompetition(
		withoutAccount(comp.id),
		(c) => createPatrol(c, { name: 'Dubbletten', contactName: 'Kim Testsson', members: scouts('Cleo', 'Dan') }, by),
		{
			lock: 'edit'
		}
	);
	await inCompetition(withoutAccount(comp.id), async (c) => {
		await updatePatrol(c, kept.id, { members: scouts('Alva') }, by);
		await updatePatrol(c, gone.id, { members: scouts('Cleo') }, by);
		await removePatrol(c, gone.id, by);
	});
	// Dan went before the patrol did, and is counted with it.
	expect(await counts()).toMatchObject({ contacts: 2, members: 4, removedPatrols: 1, removedMembers: 1 });
});
