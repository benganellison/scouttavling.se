import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Tx } from './db/index.ts';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';
import { aReason } from './testing/reason.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('changing the owning organisation (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { and, asc, eq, inArray, sql } = await import('drizzle-orm');
	const { randomBytes, randomInt } = await import('node:crypto');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { holding, inTurn } = await import('./testing/atOnce.ts');
	const { changeMembers } = await import('./ownership.ts');
	const { ARCHIVED, inCompetition } = await import('./inCompetition.ts');
	const { isSiteAdmin, waitForAccount, withoutAccount } = await import('./right.ts');
	const { ownerFromSettings } = await import('./changeOwningOrganisation.ts');
	const { setUserSuspended } = await import('./siteAdmin.ts');
	const { auditSubject } = await import('#lib/ui/admin/auditSubject.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const adminPage = await import('../../routes/site-admin/c/[slug]/+page.server.ts');

	const made = { users: [] as string[], organisations: [] as string[] };
	afterAll(async () => {
		if (made.users.length) await db.delete(schema.competition).where(inArray(schema.competition.createdBy, made.users));
		if (made.organisations.length) await db.delete(schema.organisation).where(inArray(schema.organisation.id, made.organisations));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
	});

	const PRESENT = { groupNo: '901', name: 'Påhittsby scoutkår' };
	const OTHER = { groupNo: '902', name: 'Hittepå scoutkår' };
	const THIRD = { groupNo: '903', name: 'Låtsasviks scoutkår' };
	type Kar = typeof PRESENT;
	async function person(...groups: Kar[]) {
		const memberNo = `8${String(randomInt(1e8)).padStart(8, '0')}`;
		const [u] = await db.insert(schema.appUser).values({ memberNo, name: 'Påhittad', groups }).returning();
		made.users.push(u.id);
		return u.id;
	}
	async function siteAdmin(...groups: Kar[]) {
		const id = await person(...groups);
		await db.insert(schema.siteAdmin).values({ userId: id, grantedBy: 'cli:test', reason: 'Påhittad anledning' });
		return id;
	}
	async function organisation(name: string, ...representatives: string[]) {
		const [o] = await db.insert(schema.organisation).values({ name, orgNo: inventedOrgNo() }).returning();
		made.organisations.push(o.id);
		for (const id of representatives) {
			const [{ memberNo }] = await db.select().from(schema.appUser).where(eq(schema.appUser.id, id));
			await db.insert(schema.organisationRepresentative).values({ organisationId: o.id, memberNo });
		}
		return { id: o.id, key: `organisation:${o.id}`, orgNo: o.orgNo };
	}
	const KAR = { ownerGroupKind: 'kar', ownerGroupNo: PRESENT.groupNo, ownerGroupName: PRESENT.name } as const;
	const NONE = { ownerGroupKind: null, ownerGroupNo: null, ownerGroupName: null };
	async function competition(present: typeof KAR | typeof NONE = KAR) {
		const [owner, organiser] = [await person(PRESENT, OTHER), await person(THIRD)];
		const [{ id, slug }] = await db
			.insert(schema.competition)
			.values({
				slug: `co-${randomBytes(5).toString('hex')}`,
				name: 'Påhittstävlingen',
				startDate: '2099-05-16',
				endDate: '2099-05-16',
				patrolCodeKey: 'k',
				createdBy: owner,
				...present
			})
			.returning();
		await db.insert(schema.competitionMember).values([
			{ competitionId: id, userId: owner, role: 'owner' },
			{ competitionId: id, userId: organiser, role: 'organiser' }
		]);
		return { id, slug, owner, organiser };
	}
	type C = Awaited<ReturnType<typeof competition>>;
	const addOwner = (c: C, userId: string) => db.insert(schema.competitionMember).values({ competitionId: c.id, userId, role: 'owner' });
	const saved = async (c: C) => (await db.select().from(schema.competition).where(eq(schema.competition.id, c.id)))[0];
	const ownerNo = async (c: C) => (await saved(c)).ownerGroupNo;

	const saveBasics = (c: C, userId: string, owner?: string, more: Fields = {}, admin = false) =>
		settings.actions.basics(
			pageEvent({
				slug: c.slug,
				userId,
				siteAdmin: admin,
				form: { name: 'Påhittstävlingen', date: '2099-05-16', location: 'Skogen', ...(owner === undefined ? {} : { owner }), ...more }
			})
		);
	const REASON = aReason('Ägaren har bett om det');
	const onBehalf = (c: C, admin: string, owner: string, reason: Fields[string] = REASON) =>
		adminPage.actions.owningOrganisation(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true, form: { owner, reason } }));
	const holdingOrganisation = (id: string) => (tx: Tx) => tx.select().from(schema.organisation).where(eq(schema.organisation.id, id)).for('update');
	const suspend = (userId: string, admin: string) => setUserSuspended({ id: admin } as never, userId, true, REASON);
	const OK = { ok: true };
	const refusedOwner = { status: 400, data: { section: 'basics', errors: { owner: expect.any(String) } } };

	const rows = (c: C) =>
		db
			.select()
			.from(schema.auditLog)
			.where(and(eq(schema.auditLog.competitionId, c.id), eq(schema.auditLog.action, 'competition.owning_organisation')))
			.orderBy(asc(schema.auditLog.at));
	async function ownersLogNewestFirst(c: C): Promise<string[]> {
		const { audit } = await settings.load(pageEvent({ slug: c.slug, userId: c.owner }));
		return audit.map((r: Parameters<typeof auditSubject>[0] & { actionText: string }) => `${r.actionText}: ${auditSubject(r)}`);
	}

	describe('in the settings, an owner', () => {
		it('gets a choice, and changes it to one of their own, which is logged', async () => {
			const c = await competition();
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.owner }))).toMatchObject({
				owner: 'kar:901',
				owners: [{ key: 'kar:901' }, { key: 'kar:902' }]
			});
			expect(await saveBasics(c, c.owner, 'kar:902')).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ownerGroupKind: 'kar', ownerGroupNo: '902', ownerGroupName: OTHER.name, location: 'Skogen' });
			expect(await rows(c)).toMatchObject([{ actorUserId: c.owner, actorKind: 'user', targetType: 'competition', targetId: c.id, reason: null }]);
			expect(await ownersLogNewestFirst(c)).toEqual(['Bytte arrangerande organisation: Påhittsby scoutkår → Hittepå scoutkår']);
		});

		it('logs a change to and from an organisation outside Scoutnet, by its id and with its name of today', async () => {
			const c = await competition();
			const o = await organisation('Gamla namnet', c.owner);
			expect(await saveBasics(c, c.owner, o.key)).toMatchObject(OK);
			expect(await saveBasics(c, c.owner, 'kar:902')).toMatchObject(OK);
			expect((await rows(c)).map((r) => r.details)).toEqual([
				{ from: { kind: 'kar', no: '901', name: PRESENT.name }, to: { kind: 'organisation', no: o.id } },
				{ from: { kind: 'organisation', no: o.id }, to: { kind: 'kar', no: '902', name: OTHER.name } }
			]);
			await db.update(schema.organisation).set({ name: 'Nya namnet' }).where(eq(schema.organisation.id, o.id));
			expect(await ownersLogNewestFirst(c)).toEqual([
				'Bytte arrangerande organisation: Nya namnet (utanför Scoutnet) → Hittepå scoutkår',
				'Bytte arrangerande organisation: Påhittsby scoutkår → Nya namnet (utanför Scoutnet)'
			]);
		});

		it('logs a change between an organisation and a kår with the same number', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.owner);
			await db
				.update(schema.appUser)
				.set({ groups: [{ groupNo: o.id, name: OTHER.name }] })
				.where(eq(schema.appUser.id, c.owner));
			expect(await saveBasics(c, c.owner, o.key)).toMatchObject(OK);
			expect(await saveBasics(c, c.owner, `kar:${o.id}`)).toMatchObject(OK);
			expect((await ownersLogNewestFirst(c))[0]).toBe('Bytte arrangerande organisation: Hittepåföreningen (utanför Scoutnet) → Hittepå scoutkår');
		});

		it('writes nothing in the log when it is the same one, also when a kår has a new name', async () => {
			const c = await competition();
			await db
				.update(schema.appUser)
				.set({ groups: [{ groupNo: '901', name: 'Nya Påhittsby scoutkår' }] })
				.where(eq(schema.appUser.id, c.owner));
			expect(await saveBasics(c, c.owner, 'kar:901')).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ownerGroupName: 'Nya Påhittsby scoutkår', location: 'Skogen' });
			expect(await rows(c)).toEqual([]);
		});

		it('writes and changes nothing when the choice is refused, or another field is wrong', async () => {
			const c = await competition();
			expect(await saveBasics(c, c.owner, 'kar:903')).toMatchObject(refusedOwner);
			expect(await saveBasics(c, c.owner, 'kar:902', { name: '' })).toMatchObject({ status: 400, data: { errors: { name: expect.any(String) } } });
			expect(await saved(c)).toMatchObject({ ownerGroupNo: '901', location: null });
			expect(await rows(c)).toEqual([]);
		});

		it('must choose in a competition without one, if there is something to choose', async () => {
			const c = await competition(NONE);
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.owner }))).toMatchObject({ owner: '' });
			for (const sent of [undefined, '']) expect(await saveBasics(c, c.owner, sent)).toMatchObject(refusedOwner);
			const nothingToChoose = await person();
			await addOwner(c, nothingToChoose);
			expect(await saveBasics(c, nothingToChoose)).toMatchObject(OK);
			expect(await rows(c)).toEqual([]);
			expect(await saveBasics(c, c.owner, 'kar:902')).toMatchObject(OK);
			expect(await ownersLogNewestFirst(c)).toEqual(['Bytte arrangerande organisation: ingen → Hittepå scoutkår']);
		});
	});

	describe('in the settings, an old page', () => {
		const openPage = async (c: C, userId: string): Promise<string> => (await settings.load(pageEvent({ slug: c.slug, userId }))).owner;

		it('doesn’t undo another owner’s change, and saves the rest', async () => {
			for (const present of [KAR, NONE]) {
				const c = await competition(present);
				const second = await person(PRESENT);
				await addOwner(c, second);
				const ownerWhenLoaded = await openPage(c, second);
				expect(await saveBasics(c, c.owner, 'kar:902')).toMatchObject(OK);
				expect(await saveBasics(c, second, ownerWhenLoaded, { ownerWhenLoaded, location: 'Ängen' })).toMatchObject(OK);
				expect(await saved(c)).toMatchObject({ ownerGroupNo: '902', ownerGroupName: OTHER.name, location: 'Ängen' });
				expect(await rows(c)).toHaveLength(1);
			}
		});

		it('still makes the change that is chosen on it', async () => {
			const c = await competition();
			const second = await person(THIRD);
			await addOwner(c, second);
			const ownerWhenLoaded = await openPage(c, second);
			expect(await saveBasics(c, c.owner, 'kar:902')).toMatchObject(OK);
			expect(await saveBasics(c, second, 'kar:903', { ownerWhenLoaded })).toMatchObject(OK);
			expect(await ownerNo(c)).toBe('903');
		});

		it('from before an organiser became an owner has no choice, and saves the rest', async () => {
			const c = await competition();
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({ owners: [] });
			await db.update(schema.competitionMember).set({ role: 'owner' }).where(eq(schema.competitionMember.userId, c.organiser));
			expect(await saveBasics(c, c.organiser)).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ...KAR, location: 'Skogen' });
			expect(await rows(c)).toEqual([]);
		});

		it('must still choose in a competition without one', async () => {
			const c = await competition(NONE);
			expect(await saveBasics(c, c.owner, '', { ownerWhenLoaded: '' })).toMatchObject(refusedOwner);
		});
	});

	describe('an owner who is suspended', () => {
		it('while a site admin’s save waits for the organisation can’t be the one who can choose it', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.owner);
			const admin = await siteAdmin();
			const [change, suspended] = await inTurn(
				holdingOrganisation(o.id),
				() => onBehalf(c, admin, o.key),
				() => suspend(c.owner, admin)
			);
			expect(suspended.status).toBe('fulfilled');
			expect(change).toMatchObject({ value: { status: 400 } });
			expect(await ownerNo(c)).toBe('901');
			expect(await rows(c)).toEqual([]);
		});

		it('while their own save waits for the organisation is suspended when it is saved', async () => {
			const c = await competition();
			const o = await organisation('Hittepåföreningen', c.owner);
			const admin = await siteAdmin();
			const [change, suspended] = await inTurn(
				holdingOrganisation(o.id),
				() => saveBasics(c, c.owner, o.key),
				() => suspend(c.owner, admin)
			);
			expect(change).toMatchObject({ value: OK });
			expect(suspended.status).toBe('fulfilled');
			expect(await ownerNo(c)).toBe(o.id);
			await expect((async () => saveBasics(c, c.owner, 'kar:901'))()).rejects.toMatchObject({ status: 403 });
		});

		it('after that waits until the choice is saved', async () => {
			const c = await competition();
			await inCompetition(
				withoutAccount(c.id),
				async (held) => {
					expect(await ownerFromSettings(held, c.owner, 'kar:902', 'kar:901')).toMatchObject({ owner: { ownerGroupNo: '902' } });
					await expect(db.select().from(schema.appUser).where(eq(schema.appUser.id, c.owner)).for('update', { noWait: true })).rejects.toThrow();
				},
				{ lock: 'edit' }
			);
		});
	});

	describe('in the settings, an organiser', () => {
		it('sees which it is, without a choice, and saves the rest', async () => {
			const c = await competition();
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({ owners: [], ownerName: PRESENT.name });
			expect(await saveBasics(c, c.organiser)).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ...KAR, location: 'Skogen' });
			expect(await saveBasics(c, c.organiser, 'kar:901', { location: 'Ängen' })).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ...KAR, location: 'Ängen' });
			expect(await rows(c)).toEqual([]);
		});

		it('saves in a competition without an owning organisation', async () => {
			const c = await competition(NONE);
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({ owners: [], ownerName: null });
			expect(await saveBasics(c, c.organiser)).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ...NONE, location: 'Skogen' });
		});

		it('leaves an organisation outside Scoutnet, and its name, as they are', async () => {
			const c = await competition();
			const o = await organisation('Gamla namnet', c.owner, c.organiser);
			expect(await saveBasics(c, c.owner, o.key)).toMatchObject(OK);
			await db.update(schema.organisation).set({ name: 'Nya namnet' }).where(eq(schema.organisation.id, o.id));
			expect(await saveBasics(c, c.organiser, undefined, { location: 'Ängen' })).toMatchObject(OK);
			expect(await saved(c)).toMatchObject({ ownerGroupKind: 'organisation', ownerGroupNo: o.id, ownerGroupName: 'Gamla namnet', location: 'Ängen' });
			expect(await settings.load(pageEvent({ slug: c.slug, userId: c.organiser }))).toMatchObject({ ownerName: 'Gamla namnet (utanför Scoutnet)' });
		});

		it('is refused when another is sent by hand, also one of their own, and nothing is saved', async () => {
			for (const present of [KAR, NONE]) {
				const c = await competition(present);
				const o = await organisation('Hittepåföreningen', c.organiser);
				for (const sent of ['kar:903', 'kar:902', o.key, '901', present === KAR ? '' : 'kar:901'])
					expect(await saveBasics(c, c.organiser, sent), sent).toMatchObject(refusedOwner);
				expect(await saved(c)).toMatchObject({ ...present, location: null });
				expect(await rows(c)).toEqual([]);
			}
		});

		it('is what an owner is from the moment they no longer are one, also when the save had to wait', async () => {
			const c = await competition();
			await addOwner(c, await person());
			const [demoted, change] = await inTurn(
				holding(c.id),
				() => changeMembers({ kind: 'competition', id: c.id }, { kind: 'user', userId: c.owner }, [{ op: 'set', userId: c.owner, role: 'organiser' }]),
				() => saveBasics(c, c.owner, 'kar:902')
			);
			expect(demoted.status).toBe('fulfilled');
			expect(change).toMatchObject({ value: refusedOwner });
			expect(await saved(c)).toMatchObject({ ownerGroupNo: '901', location: null });
		});
	});

	describe('a site admin', () => {
		it('with temporary access has the rights of an organiser', async () => {
			const c = await competition();
			const admin = await siteAdmin(OTHER);
			await db.insert(schema.siteAdminAccess).values({ competitionId: c.id, userId: admin, reason: REASON, expiresAt: new Date(Date.now() + 3_600_000) });
			expect(await settings.load(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true }))).toMatchObject({ owners: [], ownerName: PRESENT.name });
			expect(await saveBasics(c, admin, 'kar:902', {}, true)).toMatchObject(refusedOwner);
			expect(await saved(c)).toMatchObject({ ownerGroupNo: '901', location: null });
			expect(await saveBasics(c, admin, undefined, {}, true)).toMatchObject(OK);
			expect(await rows(c)).toEqual([]);
		});

		it('changes it from their own page with a reason, and the owners see both in their log', async () => {
			const c = await competition();
			const admin = await siteAdmin();
			expect(await onBehalf(c, admin, 'kar:902')).toMatchObject({ section: 'owner', ok: true });
			expect(await saved(c)).toMatchObject({ ownerGroupKind: 'kar', ownerGroupNo: '902', ownerGroupName: OTHER.name });
			expect(await rows(c)).toMatchObject([{ actorUserId: admin, actorKind: 'site_admin', reason: REASON }]);
			expect(await ownersLogNewestFirst(c)).toEqual(['Bytte arrangerande organisation: Påhittsby scoutkår → Hittepå scoutkår']);
		});

		it('can choose what at least one of the owners can, and nothing else, not even their own', async () => {
			const c = await competition();
			const second = await person(THIRD, OTHER);
			await addOwner(c, second);
			const o = await organisation('Hittepåföreningen', second);
			const MINE = { groupNo: '904', name: 'Plattformens scoutkår' };
			const admin = await siteAdmin(MINE);
			const theirs = await organisation('Annans förening', admin, c.organiser);
			const { owners } = await adminPage.load(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true }));
			expect(owners.map((x: { key: string }) => x.key).sort()).toEqual(['kar:901', 'kar:902', 'kar:903', o.key].sort());
			for (const sent of ['kar:904', theirs.key, '', '902', 'kar:999'])
				expect(await onBehalf(c, admin, sent), sent).toMatchObject({ status: 400, data: { section: 'owner', error: expect.any(String) } });
			expect(await ownerNo(c)).toBe('901');
			expect(await rows(c)).toEqual([]);
			expect(await onBehalf(c, admin, o.key)).toMatchObject(OK);
			expect(await ownerNo(c)).toBe(o.id);
		});

		it('can’t choose what only an organiser, a former owner or a suspended owner could', async () => {
			const c = await competition();
			const suspended = await person(THIRD);
			await addOwner(c, suspended);
			await db.update(schema.appUser).set({ suspendedAt: new Date() }).where(eq(schema.appUser.id, suspended));
			const admin = await siteAdmin();
			expect(await onBehalf(c, admin, 'kar:903')).toMatchObject({ status: 400 });
			await addOwner(c, await person());
			const [, change] = await inTurn(
				holding(c.id),
				() => changeMembers({ kind: 'competition', id: c.id }, { kind: 'site_admin', userId: admin, reason: REASON }, [{ op: 'remove', userId: c.owner }]),
				() => onBehalf(c, admin, 'kar:902')
			);
			expect(change).toMatchObject({ value: { status: 400, data: { section: 'owner' } } });
			expect(await ownerNo(c)).toBe('901');
		});

		it('needs a reason, and another organisation than the present one', async () => {
			const c = await competition();
			const admin = await siteAdmin();
			expect(await onBehalf(c, admin, 'kar:902', 'för kort')).toMatchObject({ status: 400, data: { error: expect.stringContaining('minst 10 tecken') } });
			expect(await onBehalf(c, admin, 'kar:901')).toMatchObject({ status: 400, data: { section: 'owner' } });
			expect(await ownerNo(c)).toBe('901');
			expect(await rows(c)).toEqual([]);
		});

		it('is refused when the reason holds a personnummer or somebody’s member number, and it isn’t stored', async () => {
			const c = await competition();
			const admin = await siteAdmin();
			const short = String(randomInt(3000, 9999));
			await db.update(schema.appUser).set({ memberNo: short }).where(eq(schema.appUser.id, c.organiser));
			const [{ memberNo }] = await db.select().from(schema.appUser).where(eq(schema.appUser.id, c.owner));
			for (const reason of ['1005121234 mejlade om det', `Medlem ${memberNo} bad om det`, `Medlem ${short} bad om det`, 'Nummer 3000001 bad om det']) {
				const r = await onBehalf(c, admin, 'kar:902', reason);
				expect(r, reason).toMatchObject({ status: 400, data: { section: 'owner', error: expect.stringContaining('Anledningen innehåller') } });
				expect(JSON.stringify(r)).not.toMatch(/\d{4}/);
			}
			expect(await ownerNo(c)).toBe('901');
			expect(await rows(c)).toEqual([]);
		});

		it('is refused when the reason can’t be stored or read', async () => {
			const c = await competition();
			const admin = await siteAdmin();
			for (const [reason, says] of [
				['En påhittad\0anledning', 'går att spara'],
				[new File(['En påhittad anledning'], 'anledning.txt'), 'minst 10 tecken'],
				['\u200b'.repeat(12), 'minst 10 tecken'],
				['\u2060 \u00ad '.repeat(6), 'minst 10 tecken']
			] as const)
				expect(await onBehalf(c, admin, 'kar:902', reason)).toMatchObject({ status: 400, data: { section: 'owner', error: expect.stringContaining(says) } });
			expect(await ownerNo(c)).toBe('901');
			expect(await rows(c)).toEqual([]);
		});

		it('can write the number of the organisation that is chosen in the reason, but no other', async () => {
			const c = await competition();
			const admin = await siteAdmin();
			const [chosen, another] = [await organisation('Hittepåföreningen', c.owner), await organisation('Annans förening')];
			const reasonWith = (orgNo: string) => `Föreningen ${orgNo.slice(0, 6)}-${orgNo.slice(6)} arrangerar`;
			expect(await onBehalf(c, admin, chosen.key, reasonWith(another.orgNo))).toMatchObject({ status: 400, data: { section: 'owner' } });
			expect(await onBehalf(c, admin, chosen.key, reasonWith(chosen.orgNo))).toMatchObject(OK);
			expect(await rows(c)).toMatchObject([{ reason: reasonWith(chosen.orgNo) }]);
		});

		it('can’t be suspended between the check of their right and the saving', async () => {
			const admin = await siteAdmin();
			await db.transaction(async (tx) => {
				expect(await isSiteAdmin(tx, admin)).toBe(true);
				const suspension = db.transaction(async (other) => {
					await other.execute(sql`select set_config('lock_timeout', '50', true)`);
					await waitForAccount(other, admin, 'alone');
				});
				await expect(suspension).rejects.toMatchObject({ cause: { code: '55P03' } });
			});
		});

		it('whose right is taken away while the save waits finds nothing there, and nothing is saved', async () => {
			const other = await siteAdmin();
			for (const take of [(id: string) => db.delete(schema.siteAdmin).where(eq(schema.siteAdmin.userId, id)), (id: string) => suspend(id, other)]) {
				const c = await competition();
				const admin = await siteAdmin();
				const [change, taken] = await inTurn(
					holding(c.id),
					() => onBehalf(c, admin, 'kar:902'),
					async () => take(admin)
				);
				expect(taken.status).toBe('fulfilled');
				expect(change).toMatchObject({ status: 'rejected', reason: { status: 404 } });
				expect(await ownerNo(c)).toBe('901');
				expect(await rows(c)).toEqual([]);
			}
		});

		it('gives a competition that has none its first', async () => {
			const c = await competition(NONE);
			expect(await onBehalf(c, await siteAdmin(), 'kar:902')).toMatchObject(OK);
			expect(await ownersLogNewestFirst(c)).toEqual(['Bytte arrangerande organisation: ingen → Hittepå scoutkår']);
		});

		it('can’t change an archived competition', async () => {
			const c = await competition();
			await db.update(schema.competition).set({ anonymisedAt: new Date() }).where(eq(schema.competition.id, c.id));
			expect(await onBehalf(c, await siteAdmin(), 'kar:902')).toMatchObject({ status: 409, data: { section: 'owner', error: ARCHIVED } });
			expect(await ownerNo(c)).toBe('901');
		});

		it('is the only one with that page: everybody else gets "not found", owners too', async () => {
			const c = await competition();
			for (const userId of [c.owner, c.organiser, null])
				await expect(
					(async () => adminPage.actions.owningOrganisation(pageEvent({ slug: c.slug, userId, form: { owner: 'kar:902', reason: REASON } })))()
				).rejects.toMatchObject({ status: 404 });
			expect(await ownerNo(c)).toBe('901');
		});
	});
});
