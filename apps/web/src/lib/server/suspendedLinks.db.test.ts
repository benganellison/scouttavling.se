/**
 * Integration test against the dev/CI database. Registration and the manage page in a suspended competition. All data is
 * invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Fields } from './testing/pageEvent.ts';
import type { World } from './testing/writers.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('registration and the manage page (database)', { timeout: 30_000 }, async () => {
	const { db, schema } = await import('./db/index.ts');
	const { asc, eq, inArray } = await import('drizzle-orm');
	const { randomToken, sha256 } = await import('./auth.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { newWorld } = await import('./testing/writers.ts');
	const { inPhonesCompetition } = await import('./field/device.ts');
	const registerPage = await import('../../routes/t/[slug]/anmal/+page.server.ts');
	const managePage = await import('../../routes/m/[token]/+page.server.ts');

	const worlds: World[] = [];
	async function world() {
		const w = await newWorld();
		worlds.push(w);
		return w;
	}
	afterAll(async () => {
		if (!worlds.length) return;
		const ids = worlds.map((w) => w.comp.id);
		await db.delete(schema.competition).where(inArray(schema.competition.id, ids));
		await db.delete(schema.appUser).where(
			inArray(
				schema.appUser.id,
				worlds.flatMap((w) => [w.owner, w.organiser, w.other])
			)
		);
	});

	const contact: Fields = {
		contactIsLeader: 'on',
		contactPhone: '070-123 45 67',
		contactEmail: 'bo@example.org',
		firstName: 'Bo',
		lastName: 'Påhittad',
		leader: '0'
	};
	const change = (w: World, values: Partial<typeof schema.competition.$inferInsert>) => async () => {
		await db.update(schema.competition).set(values).where(eq(schema.competition.id, w.comp.id));
	};
	const register = (w: World, beforeForm: () => Promise<void>) =>
		registerPage.actions.default(
			pageEvent({
				slug: w.comp.slug,
				userId: null,
				form: { ...contact, patrolName: 'Anmälda', troop: 'Påhittade kåren', trackId: w.trackId },
				beforeForm
			})
		);
	async function manage(w: World, beforeForm: () => Promise<void>) {
		const token = randomToken(16);
		await db
			.update(schema.patrolWithRemoved)
			.set({ manageTokenHash: await sha256(token) })
			.where(eq(schema.patrolWithRemoved.id, w.patrols[0].id));
		return managePage.actions.save(pageEvent({ slug: w.comp.slug, userId: null, form: contact, params: { token }, beforeForm }));
	}
	const names = async (w: World) => {
		const patrols = await db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, w.comp.id)).orderBy(asc(schema.patrol.number));
		const members = await db.select().from(schema.member).where(eq(schema.member.patrolId, w.patrols[0].id));
		return [patrols.map((p) => p.name), members.map((m) => m.firstName)];
	};

	it('say that the competition is suspended, keep what was typed, and save nothing', async () => {
		for (const send of [register, manage]) {
			const w = await world();
			expect(await send(w, change(w, { suspendedAt: new Date() }))).toMatchObject({
				status: 423,
				data: { errors: { form: 'Tävlingen är tillfälligt avstängd' }, values: { contactEmail: 'bo@example.org', members: [{ firstName: 'Bo' }] } }
			});
			expect(await names(w)).toEqual([['Ett', 'Två'], ['Alva']]);
		}
	});

	it('save when the competition is open again', async () => {
		for (const send of [register, manage]) {
			const w = await world();
			const answer = await send(w, async () => {
				await change(w, { suspendedAt: new Date() })();
				await change(w, { suspendedAt: null })();
			});
			expect(answer).toMatchObject(send === manage ? { saved: true } : { done: { patrolName: 'Anmälda' } });
		}
	});

	it('whether registration is open is checked when a patrol is saved, and for the manage link when its form is received', async () => {
		const w = await world();
		expect(await register(w, change(w, { registrationOpen: false }))).toMatchObject({ status: 409 });
		await change(w, { registrationOpen: true })();
		expect(await manage(w, change(w, { registrationOpen: false }))).toMatchObject({ saved: true });
		expect(await names(w)).toEqual([['Ett', 'Två'], ['Bo']]);
	});

	it('what phones send is checked by authenticateDevice, and is passed on by the entry', async () => {
		const w = await world();
		await change(w, { suspendedAt: new Date() })();
		const gone = vi.fn<() => never>();
		expect(await inPhonesCompetition(w.comp.id, async () => 'saved', gone)).toBe('saved');
		expect(gone).not.toHaveBeenCalled();
	});
});
