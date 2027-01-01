/**
 * Integration test against the dev/CI database: which owning organisations a person can choose, and that kind, number
 * and name follow together wherever they are copied. All data is invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { GokappData } from './gokappImport.ts';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('owning organisations (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { eq, inArray } = await import('drizzle-orm');
	const { randomBytes } = await import('node:crypto');
	const { chooseOwner, ownerChoices } = await import('./owningOrganisation.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { holding, inTurn } = await import('./testing/atOnce.ts');
	const newPage = await import('../../routes/admin/new/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const { writeImport } = await import('./gokappImport.ts');
	const next = await import('../../routes/admin/[slug]/next-edition/+page.server.ts');

	const run = randomBytes(4).toString('hex');
	const made = { users: [] as string[] };
	afterAll(async () => {
		const c = schema.competition;
		if (made.users.length) await db.delete(c).where(inArray(c.createdBy, made.users));
		if (made.users.length) await db.delete(schema.series).where(inArray(schema.series.createdBy, made.users));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
	});

	const EK = { groupNo: '901', name: 'Påhittsby scoutkår' };
	const ALM = { groupNo: '902', name: 'Hittepå scoutkår' };
	async function person(...groups: { groupNo: string; name: string }[]): Promise<string> {
		const [u] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-oo-${run}-${made.users.length}`, name: 'Påhittad', groups })
			.returning();
		made.users.push(u.id);
		return u.id;
	}
	const choose = (userId: string, sent: string, present?: Parameters<typeof chooseOwner>[3]) => db.transaction((tx) => chooseOwner(tx, userId, sent, present));

	describe('what a person can choose', () => {
		it('with one kår: that one', async () => {
			expect(await ownerChoices(db, await person(EK))).toEqual([{ key: 'kar:901', name: 'Påhittsby scoutkår' }]);
		});

		it('with several: all of them, in the order of the login, and with none: nothing', async () => {
			expect((await ownerChoices(db, await person(ALM, EK))).map((c) => c.key)).toEqual(['kar:902', 'kar:901']);
			expect(await ownerChoices(db, await person())).toEqual([]);
		});

		it('with the present one of a competition they don’t belong to: that one first', async () => {
			const present = { ownerGroupKind: 'kar', ownerGroupNo: '902', ownerGroupName: 'Hittepå scoutkår' } as const;
			expect((await ownerChoices(db, await person(EK), present)).map((c) => c.name)).toEqual(['Hittepå scoutkår', 'Påhittsby scoutkår']);
			expect((await ownerChoices(db, await person(EK, ALM), present)).map((c) => c.key)).toEqual(['kar:901', 'kar:902']);
			const none = { ownerGroupKind: null, ownerGroupNo: null, ownerGroupName: null };
			expect((await ownerChoices(db, await person(EK), none)).map((c) => c.key)).toEqual(['kar:901']);
		});
	});

	describe('a choice', () => {
		it('is given back as what to save, and only for one of their own', async () => {
			const two = await person(EK, ALM);
			expect(await choose(two, 'kar:902')).toEqual({ ownerGroupKind: 'kar', ownerGroupNo: '902', ownerGroupName: 'Hittepå scoutkår' });
			expect(await choose(await person(EK), 'kar:902')).toBeNull();
			expect(await choose(await person(), 'kar:901')).toBeNull();
		});

		it('needs both the kind and the number', async () => {
			const one = await person(EK);
			for (const sent of ['901', 'kar', 'kar:', ':901', 'annat:901', '']) expect(await choose(one, sent), sent).toBeNull();
		});

		it('follows the latest login, not what the person had when the page was opened', async () => {
			const one = await person(EK);
			await db
				.update(schema.appUser)
				.set({ groups: [ALM] })
				.where(inArray(schema.appUser.id, [one]));
			expect(await choose(one, 'kar:901')).toBeNull();
			expect(await choose(one, 'kar:902')).not.toBeNull();
		});

		it('can always be the present one, also when an older version saved it without a kind', async () => {
			const other = await person(EK);
			for (const ownerGroupKind of ['kar', null] as const)
				expect(await choose(other, 'kar:902', { ownerGroupKind, ownerGroupNo: '902', ownerGroupName: 'Hittepå scoutkår' })).toEqual({
					ownerGroupKind: 'kar',
					ownerGroupNo: '902',
					ownerGroupName: 'Hittepå scoutkår'
				});
			expect(await choose(other, '', { ownerGroupKind: null, ownerGroupNo: null, ownerGroupName: null })).toBeNull();
		});
	});

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	/** What the page answers: 'ok' (also for a redirect), or its refusal. */
	const press = async (action: (event: any) => any, slug: string, userId: string, form: Fields) => {
		try {
			const r = await action(pageEvent({ slug, userId, form }));
			return r?.status >= 400 ? r : 'ok';
		} catch (e) {
			if ((e as { status?: number }).status === 303) return 'ok';
			throw e;
		}
	};
	/* eslint-enable @typescript-eslint/no-explicit-any */
	const ownerOf = (r: typeof schema.competition.$inferSelect | typeof schema.series.$inferSelect | undefined) =>
		r && [r.ownerGroupKind, r.ownerGroupNo, r.ownerGroupName];
	const compAt = async (slug: string) => (await db.select().from(schema.competition).where(eq(schema.competition.slug, slug)))[0];
	const seriesAt = async (slug: string) => (await db.select().from(schema.series).where(eq(schema.series.slug, slug)))[0];

	const create = (userId: string, slug: string, owner: string, more: Fields = {}) =>
		press(newPage.actions.default, '', userId, { name: 'Påhittstävlingen', slug, date: '2099-05-16', stations: '1', track: 'Spårare', owner, ...more });
	let n = 0;
	const freeSlug = () => `oo-${run}-${++n}`;

	describe('creating a competition', () => {
		it('offers the person’s kårer, and saves the chosen one with its kind, also in a new series', async () => {
			const one = await person(EK, ALM);
			expect(await newPage.load(pageEvent({ slug: '', userId: one }))).toMatchObject({ owners: [{ key: 'kar:901' }, { key: 'kar:902' }] });
			const slug = freeSlug();
			const more = { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${slug}-serie` };
			expect(await create(one, slug, 'kar:902', more)).toBe('ok');
			expect(ownerOf(await compAt(slug))).toEqual(['kar', '902', 'Hittepå scoutkår']);
			expect(ownerOf(await seriesAt(`${slug}-serie`))).toEqual(['kar', '902', 'Hittepå scoutkår']);
		});

		it('refuses one that the person can’t choose, or a number alone, and creates nothing', async () => {
			for (const [who, sent] of [
				[await person(EK), 'kar:902'],
				[await person(EK), '901'],
				[await person(), 'kar:901']
			]) {
				const slug = freeSlug();
				// With another mistake in the form: both are shown.
				expect(await create(who, slug, sent, { name: '' })).toMatchObject({
					status: 400,
					data: { errors: { owner: expect.any(String), name: expect.any(String) }, values: { owner: sent } }
				});
				expect(await create(who, slug, sent)).toMatchObject({ status: 400, data: { errors: { owner: expect.any(String) } } });
				expect(await compAt(slug)).toBeUndefined();
			}
		});
	});

	describe('the settings', () => {
		const basics = (owner: string, more: Fields = {}): Fields => ({ name: 'Påhittstävlingen', date: '2099-05-16', owner, ...more });
		/** A competition owned by EK, with an organiser who only belongs to ALM. */
		async function competition() {
			const [owner, organiser] = [await person(EK), await person(ALM)];
			const slug = freeSlug();
			expect(await create(owner, slug, 'kar:901')).toBe('ok');
			const comp = await compAt(slug);
			await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: organiser, role: 'organiser' });
			return { slug, id: comp.id, owner, organiser };
		}

		it('offer the present one and the person’s own, and save either', async () => {
			const c = await competition();
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({
				owners: [
					{ key: 'kar:901', name: 'Påhittsby scoutkår' },
					{ key: 'kar:902', name: 'Hittepå scoutkår' }
				],
				owner: 'kar:901'
			});
			expect(await press(settings.actions.basics, c.slug, c.organiser, basics('kar:901', { location: 'Skogen' }))).toBe('ok');
			expect(await compAt(c.slug)).toMatchObject({ location: 'Skogen', ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' });
			expect(await press(settings.actions.basics, c.slug, c.organiser, basics('kar:902'))).toBe('ok');
			expect(ownerOf(await compAt(c.slug))).toEqual(['kar', '902', 'Hittepå scoutkår']);
		});

		it('keep the present one that an older version saved, and give it its kind', async () => {
			const c = await competition();
			await db.update(schema.competition).set({ ownerGroupKind: null }).where(eq(schema.competition.id, c.id));
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({ owner: 'kar:901' });
			expect(await press(settings.actions.basics, c.slug, c.organiser, basics('kar:901'))).toBe('ok');
			expect(ownerOf(await compAt(c.slug))).toEqual(['kar', '901', 'Påhittsby scoutkår']);
		});

		it('refuse one that the person can’t choose, together with the other mistakes, and save nothing', async () => {
			const c = await competition();
			for (const sent of ['kar:903', '902', ''])
				expect(await press(settings.actions.basics, c.slug, c.organiser, basics(sent, { location: 'Skogen' }))).toMatchObject({
					status: 400,
					data: { section: 'basics', errors: { owner: expect.any(String) } }
				});
			expect(await press(settings.actions.basics, c.slug, c.organiser, basics('kar:903', { name: '', date: 'x' }))).toMatchObject({
				data: { errors: { owner: expect.any(String), name: expect.any(String), date: expect.any(String) } }
			});
			expect(await compAt(c.slug)).toMatchObject({ location: null, ownerGroupNo: '901' });
		});

		it('check the choice when they save: what was taken away while it waited is refused', async () => {
			const c = await competition();
			const [saved] = await inTurn(
				holding(c.id),
				() => press(settings.actions.basics, c.slug, c.organiser, basics('kar:902')),
				() => db.update(schema.appUser).set({ groups: [] }).where(eq(schema.appUser.id, c.organiser))
			);
			expect(saved).toMatchObject({ value: { status: 400, data: { errors: { owner: expect.any(String) } } } });
			expect(ownerOf(await compAt(c.slug))).toEqual(['kar', '901', 'Påhittsby scoutkår']);
		});
	});

	describe('copies', () => {
		it('next year’s competition, and the series it gets, have that of the year they are made from, whoever makes them', async () => {
			for (const ownerGroupKind of ['kar', null] as const) {
				const owner = await person(EK);
				const slug = freeSlug();
				expect(await create(owner, slug, 'kar:901')).toBe('ok');
				await db.update(schema.competition).set({ ownerGroupKind }).where(eq(schema.competition.slug, slug));
				await db.update(schema.appUser).set({ groups: [] }).where(eq(schema.appUser.id, owner));
				expect(await press(next.actions.default, slug, owner, { name: 'Nästa', slug: `${slug}-nasta`, date_0: '2100-05-15' })).toBe('ok');
				const created = await compAt(`${slug}-nasta`);
				expect(ownerOf(created)).toEqual(['kar', '901', 'Påhittsby scoutkår']);
				const [series] = await db.select().from(schema.series).where(eq(schema.series.id, created.seriesId!));
				expect(ownerOf(series)).toEqual(['kar', '901', 'Påhittsby scoutkår']);
			}
		});

		it('an imported year has that of its series, or none when the series has none', async () => {
			const data: GokappData = {
				configName: 'Påhittade Hajken',
				tracks: [{ id: 1, name: 'Spårare' }],
				stations: [
					{
						id: 10,
						stationnumber: 1,
						stationname: 'Eldstaden',
						alltracks: true,
						minscore: 0,
						maxscore: 20,
						minstylescore: 0,
						maxstylescore: 0,
						waypoint: false,
						usedistinctscores: false,
						distinctscores: null
					}
				],
				stationTracks: [],
				patrols: [{ patrolid: 101, patrolname: 'Ekorrarna', troop: 'Hittepå scoutkår', fk_track: 1, status: 'FINISHED' }],
				scores: [{ patrol_id: 101, station_id: 10, score_point: 15, style_point: 0, visited_waypoint: false, last_saved: new Date('2023-05-13T08:00:00Z') }]
			};
			const userId = await person(EK);
			const [{ memberNo }] = await db.select().from(schema.appUser).where(eq(schema.appUser.id, userId));
			const client = postgres(URL_!, { max: 1, onnotice: () => {} });
			try {
				for (const [owner, expected] of [
					[{ ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' }, ['kar', '901', 'Påhittsby scoutkår']],
					// Saved by an older version.
					[{ ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' }, ['kar', '901', 'Påhittsby scoutkår']],
					[{}, [null, null, null]]
				] as const) {
					const series = freeSlug();
					await db.insert(schema.series).values({ slug: series, name: 'Påhittade Hajken', createdBy: userId, ...owner });
					const { slug } = await writeImport(client, data, {
						series,
						year: 2023,
						slug: `${series}-2023`,
						ownerMemberNo: memberNo,
						withTimes: true,
						operator: 'cli:test'
					});
					expect(ownerOf(await compAt(slug))).toEqual(expected);
				}
			} finally {
				await client.end();
			}
		});
	});
});
