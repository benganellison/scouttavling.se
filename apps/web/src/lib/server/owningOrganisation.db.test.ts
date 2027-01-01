/**
 * Integration test against the dev/CI database: which owning organisations a person can choose, and that kind, number
 * and name follow together wherever they are copied. All data is invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { GokappData } from './gokappImport.ts';
import type { Fields } from './testing/pageEvent.ts';
import type { Tx } from './db/index.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined, OPERATOR_EMAIL: 'drift@example.org' }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('owning organisations (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { eq, inArray } = await import('drizzle-orm');
	const { randomBytes, randomInt } = await import('node:crypto');
	const { chooseOwner, inheritedOwner, ownerChoices, ownerKey } = await import('./owningOrganisation.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { upsertUser } = await import('./auth.ts');
	const { userFromClaims } = await import('./scoutid.ts');
	const { BUSY } = await import('./inCompetition.ts');
	const { holding, inTurn } = await import('./testing/atOnce.ts');
	const newPage = await import('../../routes/admin/new/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const { writeImport } = await import('./gokappImport.ts');
	const next = await import('../../routes/admin/[slug]/next-edition/+page.server.ts');

	const run = randomBytes(4).toString('hex');
	const made = { users: [] as string[], organisations: [] as string[] };
	afterAll(async () => {
		const c = schema.competition;
		if (made.users.length) await db.delete(c).where(inArray(c.createdBy, made.users));
		if (made.users.length) await db.delete(schema.series).where(inArray(schema.series.createdBy, made.users));
		if (made.organisations.length) await db.delete(schema.organisation).where(inArray(schema.organisation.id, made.organisations));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
	});

	const EK = { groupNo: '901', name: 'Påhittsby scoutkår' };
	const ALM = { groupNo: '902', name: 'Hittepå scoutkår' };
	/** Nobody's yet: 9 digits, which real ones don't have. */
	const newMemberNo = () => `8${String(randomInt(1e8)).padStart(8, '0')}`;
	async function person(...groups: { groupNo: string; name: string }[]): Promise<string> {
		const [u] = await db.insert(schema.appUser).values({ memberNo: newMemberNo(), name: 'Påhittad', groups }).returning();
		made.users.push(u.id);
		return u.id;
	}
	const memberNoOf = async (userId: string) => (await db.select().from(schema.appUser).where(eq(schema.appUser.id, userId)))[0].memberNo;
	/** An organisation outside Scoutnet that these people represent. `key` is what a form sends, `stored` what is saved. */
	async function organisation(name: string, ...userIds: string[]) {
		const [o] = await db.insert(schema.organisation).values({ name, orgNo: inventedOrgNo() }).returning();
		made.organisations.push(o.id);
		for (const u of userIds) await db.insert(schema.organisationRepresentative).values({ organisationId: o.id, memberNo: await memberNoOf(u) });
		return { id: o.id, key: `organisation:${o.id}`, stored: ['organisation', o.id, name] };
	}
	const rename = (id: string, name: string) => db.update(schema.organisation).set({ name }).where(eq(schema.organisation.id, id));
	const noRepresentatives = (id: string, q: Tx | typeof db = db) =>
		q.delete(schema.organisationRepresentative).where(eq(schema.organisationRepresentative.organisationId, id));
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

	describe('what a representative can choose', () => {
		it('with a kår: the organisations after the kårer, by name, and said to be outside Scoutnet', async () => {
			const one = await person(ALM, EK);
			const [second, first] = [await organisation('Ödepåhittet', one), await organisation('Hittepåföreningen', one)];
			expect(await ownerChoices(db, one)).toEqual([
				{ key: 'kar:902', name: 'Hittepå scoutkår' },
				{ key: 'kar:901', name: 'Påhittsby scoutkår' },
				{ key: first.key, name: 'Hittepåföreningen (utanför Scoutnet)' },
				{ key: second.key, name: 'Ödepåhittet (utanför Scoutnet)' }
			]);
		});

		it('without a kår: the organisation alone, and nobody else gets it', async () => {
			const one = await person();
			const o = await organisation('Hittepåföreningen', one);
			expect((await ownerChoices(db, one)).map((c) => c.key)).toEqual([o.key]);
			expect(await ownerChoices(db, await person())).toEqual([]);
			expect(await choose(one, o.key)).toEqual({ ownerGroupKind: 'organisation', ownerGroupNo: o.id, ownerGroupName: 'Hittepåföreningen' });
			expect(await choose(await person(EK), o.key)).toBeNull();
		});

		it('from the first login, when they were added before it', async () => {
			const memberNo = newMemberNo();
			const o = await organisation('Hittepåföreningen');
			await db.insert(schema.organisationRepresentative).values({ organisationId: o.id, memberNo });
			const { id } = await upsertUser(userFromClaims({ scoutnet_member_no: memberNo, name: 'Ny Påhittad' })!);
			made.users.push(id);
			expect((await ownerChoices(db, id)).map((c) => c.key)).toEqual([o.key]);
			expect(await choose(id, o.key)).not.toBeNull();
		});

		it('never one for the other, when a kår and an organisation have the same number', async () => {
			const representative = await person();
			const o = await organisation('Hittepåföreningen', representative);
			const inKar = await person({ groupNo: o.id, name: 'Påhittsby scoutkår' });
			expect(await choose(representative, `kar:${o.id}`)).toBeNull();
			expect(await choose(inKar, o.key)).toBeNull();
			expect(await choose(inKar, `kar:${o.id}`)).toEqual({ ownerGroupKind: 'kar', ownerGroupNo: o.id, ownerGroupName: 'Påhittsby scoutkår' });
			// The competition's present one is the kår: the organisation is another choice.
			const present = { ownerGroupKind: 'kar', ownerGroupNo: o.id, ownerGroupName: 'Påhittsby scoutkår' } as const;
			expect((await ownerChoices(db, representative, present)).map((c) => c.key)).toEqual([`kar:${o.id}`, o.key]);
		});

		it('not with something that isn’t an id, or that no organisation has', async () => {
			const one = await person(EK);
			for (const sent of ['organisation:', 'organisation:901', "organisation:'", 'organisation:00000000-0000-4000-8000-000000000000'])
				expect(await choose(one, sent), sent).toBeNull();
		});

		it('the present one with the name it was saved with, also after a rename and for a representative', async () => {
			const [representative, other] = [await person(EK), await person(EK)];
			const o = await organisation('Gamla namnet', representative);
			const present = { ownerGroupKind: 'organisation', ownerGroupNo: o.id, ownerGroupName: 'Gamla namnet' } as const;
			await rename(o.id, 'Nya namnet');
			for (const who of [representative, other]) {
				expect((await ownerChoices(db, who, present)).find((c) => c.key === o.key)?.name).toBe('Gamla namnet (utanför Scoutnet)');
				expect(await choose(who, o.key, present)).toEqual(present);
			}
			// Chosen anew, it has the new one. A kår's follows the login, as before.
			expect((await choose(representative, o.key))?.ownerGroupName).toBe('Nya namnet');
			const kar = { ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Gamla kåren' } as const;
			expect((await choose(representative, 'kar:901', kar))?.ownerGroupName).toBe('Påhittsby scoutkår');
		});
	});

	describe('what a version that knows no kinds has saved', () => {
		const ID = '5b0e7c1a-3f52-4d0e-9a53-0d6c2f1f7a11';
		it.each([
			['a kår instead of an organisation, with the kind left behind', 'organisation', '902', 'kar'],
			['a kår', null, '902', 'kar'],
			['a copy of what an organisation owned', null, ID, 'organisation'],
			['nothing: an organisation as it was', 'organisation', ID, 'organisation']
		] as const)('%s', async (_, ownerGroupKind, ownerGroupNo, kind) => {
			const saved = { ownerGroupKind, ownerGroupNo, ownerGroupName: 'Påhittad' };
			const right = { ...saved, ownerGroupKind: kind };
			expect(ownerKey(saved)).toBe(`${kind}:${ownerGroupNo}`);
			expect(inheritedOwner(saved)).toEqual(right);
			expect(await choose(await person(), `${kind}:${ownerGroupNo}`, saved)).toEqual(right);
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

	/** For `inTurn`: removes everybody who represents it, as far as the others can see when it lets go. */
	const removing = (id: string) => async (tx: Tx) => {
		await tx.select().from(schema.organisation).where(eq(schema.organisation.id, id)).for('update');
		await noRepresentatives(id, tx);
	};

	describe('a representative creating a competition', () => {
		it('can do it without a kår, with a new series too', async () => {
			const one = await person();
			const o = await organisation('Hittepåföreningen', one);
			expect(await newPage.load(pageEvent({ slug: '', userId: one }))).toMatchObject({ owners: [{ key: o.key }] });
			const slug = freeSlug();
			expect(await create(one, slug, o.key, { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${slug}-serie` })).toBe('ok');
			expect(ownerOf(await compAt(slug))).toEqual(o.stored);
			expect(ownerOf(await seriesAt(`${slug}-serie`))).toEqual(o.stored);
		});

		it('with neither a kår nor an organisation gets nothing to choose, and the address of who can help', async () => {
			expect(await newPage.load(pageEvent({ slug: '', userId: await person() }))).toMatchObject({ owners: [], operatorEmail: 'drift@example.org' });
		});

		it('is the only one who can: refused by hand for others, in the same words as for one that doesn’t exist', async () => {
			const o = await organisation('Hittepåföreningen', await person());
			const answers = [];
			for (const sent of [o.key, 'organisation:00000000-0000-4000-8000-000000000000', 'organisation:x']) {
				const slug = freeSlug();
				const answer = await create(await person(EK), slug, sent);
				expect(answer).toMatchObject({ status: 400 });
				answers.push(answer.data.errors);
				expect(await compAt(slug)).toBeUndefined();
			}
			expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
		});

		it('is refused when removed after the page was opened, without logging out', async () => {
			const one = await person(EK);
			const o = await organisation('Hittepåföreningen', one);
			expect((await newPage.load(pageEvent({ slug: '', userId: one }))).owners.map((c: { key: string }) => c.key)).toContain(o.key);
			await noRepresentatives(o.id);
			expect(await create(one, freeSlug(), o.key)).toMatchObject({ status: 400, data: { errors: { owner: expect.any(String) } } });
		});

		it('is refused when removed between the check of the form and the saving, and nothing is created', async () => {
			const one = await person(EK);
			const o = await organisation('Hittepåföreningen', one);
			const slug = freeSlug();
			const [created] = await inTurn(removing(o.id), () =>
				create(one, slug, o.key, { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${slug}-serie` })
			);
			expect(created).toMatchObject({
				value: { status: 400, data: { errors: { owner: expect.any(String) }, values: { owner: o.key, name: 'Påhittstävlingen' } } }
			});
			expect([await compAt(slug), await seriesAt(`${slug}-serie`)]).toEqual([undefined, undefined]);
		});

		it('doesn’t wait to open the form, and holds the organisation from the choice until it is saved', async () => {
			const one = await person();
			const o = await organisation('Hittepåföreningen', one);
			await db
				.transaction(async (tx) => {
					await removing(o.id)(tx);
					expect(await newPage.load(pageEvent({ slug: '', userId: one }))).toMatchObject({ owners: [{ key: o.key }] });
					tx.rollback();
				})
				.catch((e: Error) => expect(e.message).toBe('Rollback'));
			await db.transaction(async (tx) => {
				await chooseOwner(tx, one, o.key);
				await expect(db.select().from(schema.organisation).where(eq(schema.organisation.id, o.id)).for('no key update', { noWait: true })).rejects.toThrow();
			});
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

		it('let an organiser who represents an organisation choose it, and nobody else', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.organiser);
			expect(await press(settings.actions.basics, c.slug, c.owner, basics(o.key, { location: 'Skogen' }))).toMatchObject({
				status: 400,
				data: { errors: { owner: expect.any(String) } }
			});
			expect(await compAt(c.slug)).toMatchObject({ location: null, ownerGroupNo: '901' });
			expect(await press(settings.actions.basics, c.slug, c.organiser, basics(o.key))).toBe('ok');
			expect(ownerOf(await compAt(c.slug))).toEqual(o.stored);
		});

		it('refuse an organisation that was taken from the person while the save waited', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.organiser);
			const [saved] = await inTurn(removing(o.id), () => press(settings.actions.basics, c.slug, c.organiser, basics(o.key)));
			expect(saved).toMatchObject({ value: { status: 400, data: { errors: { owner: expect.any(String) } } } });
			expect(ownerOf(await compAt(c.slug))).toEqual(['kar', '901', 'Påhittsby scoutkår']);
		});

		it('say that many are saving when the organisation can’t be had in time, as a new competition does', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.organiser);
			const slug = freeSlug();
			await db.transaction(async (tx) => {
				await tx.select().from(schema.organisation).where(eq(schema.organisation.id, o.id)).for('update');
				const ends = await Promise.allSettled([
					press(settings.actions.basics, c.slug, c.organiser, basics(o.key, { location: 'Skogen' })),
					create(c.organiser, slug, o.key)
				]);
				const busy = { status: 'rejected', reason: { status: 503, body: { message: BUSY } } };
				expect(ends).toMatchObject([busy, busy]);
			});
			expect(await compAt(c.slug)).toMatchObject({ location: null, ownerGroupNo: '901' });
			expect(await compAt(slug)).toBeUndefined();
		}, 20_000);

		it('keep the organisation and its name when something else is saved, whoever saves and without waiting for it', async () => {
			const c = await competition();
			const o = await organisation('Gamla namnet', c.owner);
			expect(await press(settings.actions.basics, c.slug, c.owner, basics(o.key))).toBe('ok');
			await rename(o.id, 'Nya namnet');
			await db.transaction(async (tx) => {
				await tx.select().from(schema.organisation).where(eq(schema.organisation.id, o.id)).for('update');
				for (const [who, location] of [
					[c.organiser, 'Skogen'],
					[c.owner, 'Ängen']
				]) {
					expect(await settings.load(pageEvent({ slug: c.slug, userId: who }))).toMatchObject({ owner: o.key });
					expect(await press(settings.actions.basics, c.slug, who, basics(o.key, { location }))).toBe('ok');
					const saved = await compAt(c.slug);
					expect([saved.location, ...ownerOf(saved)!]).toEqual([location, ...o.stored]);
				}
			});
		});

		it('offer a site admin with temporary access only what is the site admin’s own', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.owner);
			const admin = await person(ALM);
			await db.insert(schema.siteAdmin).values({ userId: admin, grantedBy: 'cli:test', reason: 'Påhittad anledning' });
			await db
				.insert(schema.siteAdminAccess)
				.values({ competitionId: c.id, userId: admin, reason: 'Påhittad anledning', expiresAt: new Date(Date.now() + 3_600_000) });
			const loaded = await settings.load(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true }));
			expect(loaded.owners.map((x: { key: string }) => x.key)).toEqual(['kar:901', 'kar:902']);
			expect(await settings.actions.basics(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true, form: basics(o.key) }))).toMatchObject({ status: 400 });
		});

		it('are closed to somebody who only represents the organisation, and a role makes nobody a representative', async () => {
			const c = await competition();
			const representative = await person();
			const o = await organisation('Hittepåföreningen', representative, c.owner);
			expect(await press(settings.actions.basics, c.slug, c.owner, basics(o.key))).toBe('ok');
			await expect(async () => settings.load(pageEvent({ slug: c.slug, userId: representative }))).rejects.toMatchObject({ status: 403 });
			await expect(press(settings.actions.basics, c.slug, representative, basics(o.key))).rejects.toMatchObject({ status: 403 });
			expect((await ownerChoices(db, c.organiser)).map((x) => x.key)).toEqual(['kar:902']);
			expect(await create(c.organiser, freeSlug(), o.key)).toMatchObject({ status: 400 });
		});
	});

	describe('copies', () => {
		it('of what an organisation owns have it too, also when nobody represents it any more', async () => {
			const one = await person();
			const o = await organisation('Hittepåföreningen', one);
			const slug = freeSlug();
			expect(await create(one, slug, o.key)).toBe('ok');
			await noRepresentatives(o.id);
			expect(await press(next.actions.default, slug, one, { name: 'Nästa', slug: `${slug}-nasta`, date_0: '2100-05-15' })).toBe('ok');
			const created = await compAt(`${slug}-nasta`);
			expect(ownerOf(created)).toEqual(o.stored);
			const [series] = await db.select().from(schema.series).where(eq(schema.series.id, created.seriesId!));
			expect(ownerOf(series)).toEqual(o.stored);
		});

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
			const outside = await organisation('Hittepåföreningen');
			const client = postgres(URL_!, { max: 1, onnotice: () => {} });
			try {
				for (const [owner, expected] of [
					[{ ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' }, ['kar', '901', 'Påhittsby scoutkår']],
					// Saved by an older version.
					[{ ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' }, ['kar', '901', 'Påhittsby scoutkår']],
					[
						{ ownerGroupKind: 'organisation', ownerGroupNo: outside.id, ownerGroupName: 'Hittepåföreningen' },
						['organisation', outside.id, 'Hittepåföreningen']
					],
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
