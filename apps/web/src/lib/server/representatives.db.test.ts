/**
 * Integration test against the dev/CI database: representatives of an organisation outside Scoutnet add and remove each
 * other, and a site admin helps, through the pages. Adding the organisation itself: organisations.db.test.ts. All data
 * is invented and removed afterwards (audit rows stay: append-only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('representatives of an organisation outside Scoutnet (database)', async () => {
	const { randomInt } = await import('node:crypto');
	const { eq, inArray } = await import('drizzle-orm');
	const { db, schema } = await import('./db/index.ts');
	const { listAudit } = await import('./audit.ts');
	const { upsertUser } = await import('./auth.ts');
	const { userFromClaims } = await import('./scoutid.ts');
	const { setUserSuspended } = await import('./siteAdmin.ts');
	const { ownerChoices } = await import('./owningOrganisation.ts');
	const { BUSY } = await import('./inCompetition.ts');
	const { holdAccount } = await import('./right.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { whereStored } = await import('./testing/whereStored.ts');
	const { inTurn, suspending } = await import('./testing/atOnce.ts');
	const theirs = await import('../../routes/admin/o/[id]/+page.server.ts');
	const mine = await import('../../routes/admin/+page.server.ts');
	const admins = await import('../../routes/site-admin/o/[id]/+page.server.ts');
	const adminsList = await import('../../routes/site-admin/o/+page.server.ts');

	type Person = { id: string; no: string; name: string };
	const made = { memberNos: [] as string[], organisations: [] as string[] };
	const unusedMemberNo = () => {
		const no = `9${String(randomInt(1e7)).padStart(7, '0')}`;
		made.memberNos.push(no);
		return no;
	};
	async function logIn(name: string, no = unusedMemberNo()): Promise<Person> {
		return { id: (await upsertUser(userFromClaims({ scoutnet_member_no: no, name })!)).id, no, name };
	}
	async function organisation(...who: (Person | string)[]): Promise<string> {
		const [o] = await db.insert(schema.organisation).values({ name: 'Påhittade samarbetet', orgNo: inventedOrgNo() }).returning();
		made.organisations.push(o.id);
		for (const [i, p] of who.entries())
			await db
				.insert(schema.organisationRepresentative)
				.values({ organisationId: o.id, memberNo: typeof p === 'string' ? p : p.no, addedAt: new Date(Date.UTC(2027, 0, 1, 8, i)) });
		return o.id;
	}

	let admin: Person;
	const REASON = 'Styrelsen mejlade och bad om det';
	beforeAll(async () => {
		admin = await logIn('Admin Påhittad');
		await db.insert(schema.siteAdmin).values({ userId: admin.id, grantedBy: 'cli:test', reason: 'Test' });
	});
	afterAll(async () => {
		await db.delete(schema.competition).where(inArray(schema.competition.ownerGroupNo, made.organisations));
		await db.delete(schema.series).where(inArray(schema.series.ownerGroupNo, made.organisations));
		await db.delete(schema.organisation).where(inArray(schema.organisation.id, made.organisations));
		await db.delete(schema.appUser).where(inArray(schema.appUser.memberNo, made.memberNos));
	});

	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what the app would log
	const logged: any[] = [];
	beforeEach(() => {
		logged.length = 0;
		for (const m of ['error', 'warn', 'info', 'log'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a));
		return () => {
			vi.restoreAllMocks();
			expect(logged).toEqual([]);
		};
	});

	const page = async (who: Person | null, id: string) => (await theirs.load(pageEvent({ slug: '', userId: who?.id ?? null, params: { id } })))!;
	const act = async (who: Person | null, id: string, action: 'add' | 'remove', form: Record<string, string>) =>
		theirs.actions[action](pageEvent({ slug: '', userId: who?.id ?? null, params: { id }, form }));
	const adminPage = async (id: string) => (await admins.load(pageEvent({ slug: '', userId: admin.id, siteAdmin: true, params: { id } })))!;
	const adminAct = (id: string, action: 'add' | 'remove', form: Record<string, string>, who = admin) =>
		admins.actions[action](pageEvent({ slug: '', userId: who.id, siteAdmin: true, params: { id }, form: { reason: REASON, ...form } }));

	const numbers = async (id: string) =>
		(
			await db
				.select({ no: schema.organisationRepresentative.memberNo })
				.from(schema.organisationRepresentative)
				.where(eq(schema.organisationRepresentative.organisationId, id))
				.orderBy(schema.organisationRepresentative.addedAt)
		).map((r) => r.no);
	const rowId = async (id: string, who: Person | string) =>
		(await adminPage(id)).representatives.find((r) => r.memberNo === (typeof who === 'string' ? who : who.no))!.id;
	const choices = async (who: Person) => (await ownerChoices(db, who.id)).map((c) => c.key);
	const suspend = (who: Person, suspended = true) => setUserSuspended({ id: admin.id } as never, who.id, suspended, 'Påhittad avstängning');
	const refusal = (field: string, text: string | RegExp) =>
		expect.objectContaining({ status: 400, data: expect.objectContaining({ errors: { [field]: expect.stringMatching(text) } }) });

	describe('a representative adds somebody', () => {
		it('who has never logged in, and can choose the organisation at their first login', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim);
			const no = unusedMemberNo();
			expect(await act(kim, id, 'add', { memberNo: ` ${no.slice(0, 4)}\u00a0${no.slice(4)} ` })).toMatchObject({ ok: true });
			expect((await page(kim, id)).representatives[1]).toEqual({
				id: expect.any(String),
				memberNo: no,
				name: null,
				suspended: false,
				addedBy: 'Kim Påhittad',
				addedAt: expect.any(Date)
			});
			const robin = await logIn('Robin Påhittad', no);
			expect(await choices(robin)).toEqual([`organisation:${id}`]);
			expect((await page(robin, id)).representatives[1]).toMatchObject({ name: 'Robin Påhittad' });
		});

		it('only with a member number in the form that login uses, and never a personnummer', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim);
			for (const memberNo of ['', '12', 'a@b.se', '1234567890123'])
				expect(await act(kim, id, 'add', { memberNo })).toEqual(refusal('memberNo', 'medlemsnummer'));
			const withWrongCheckDigit = `100512123${randomInt(9)}`;
			const r = await act(kim, id, 'add', { memberNo: withWrongCheckDigit });
			expect(r).toEqual(refusal('memberNo', 'personnummer'));
			expect(JSON.stringify(r)).not.toContain(withWrongCheckDigit);
			expect(await whereStored(db, withWrongCheckDigit)).toEqual([]);
			expect(await numbers(id)).toEqual([kim.no]);
		});

		it('and sees again only what has the form of a member number', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			for (const typed of ['Kim 100512-1234', 'Robin Påhittad', '100512-1234'])
				expect(await act(kim, id, 'add', { memberNo: typed })).toMatchObject({ status: 400, data: { memberNo: '' } });
			expect(await act(kim, id, 'add', { memberNo: robin.no })).toMatchObject({ status: 400, data: { memberNo: robin.no } });
		});

		it('who is already there: it is explained, and nothing changes', async () => {
			const kim = await logIn('Kim Påhittad');
			const no = unusedMemberNo();
			const id = await organisation(kim, no);
			for (const memberNo of [no, kim.no]) expect(await act(kim, id, 'add', { memberNo })).toEqual(refusal('memberNo', 'redan'));
			expect(await numbers(id)).toEqual([kim.no, no]);
			expect(await listAudit({ organisationId: id })).toEqual([]);
		});

		it('at the same moment as another adds the same person: only once', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const memberNo = unusedMemberNo();
			const ends = await inTurn(
				holdingOrganisation(id),
				() => act(kim, id, 'add', { memberNo }),
				() => act(robin, id, 'add', { memberNo })
			);
			expect(ends).toEqual([
				{ status: 'fulfilled', value: expect.objectContaining({ ok: true }) },
				{ status: 'fulfilled', value: refusal('memberNo', 'redan') }
			]);
			expect(await numbers(id)).toEqual([kim.no, robin.no, memberNo]);
			expect(await listAudit({ organisationId: id })).toHaveLength(1);
		});
	});

	const holdingOrganisation = (id: string) => (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
		tx.select().from(schema.organisation).where(eq(schema.organisation.id, id)).for('update');
	const whenReadingWhoRepresents = (representative: Person) => (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) =>
		tx.select().from(schema.appUser).where(eq(schema.appUser.id, representative.id)).for('update');
	const GONE = expect.objectContaining({ status: 404 });
	const LEFT = { status: 303, location: '/admin' };

	describe('a representative removes', () => {
		it('another, who can’t choose the organisation any more, and keeps competitions and roles', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const [comp] = await db
				.insert(schema.competition)
				.values({
					slug: `test-${crypto.randomUUID()}`,
					name: 'Påhittad',
					startDate: '2027-09-18',
					endDate: '2027-09-18',
					patrolCodeKey: 'test',
					ownerGroupKind: 'organisation',
					ownerGroupNo: id,
					ownerGroupName: 'Påhittade samarbetet'
				})
				.returning();
			await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: robin.id, role: 'owner' });
			expect(await choices(robin)).toEqual([`organisation:${id}`]);

			expect(await act(kim, id, 'remove', { representative: await rowId(id, robin) })).toMatchObject({ ok: true });
			expect(await choices(robin)).toEqual([]);
			await expect(page(robin, id)).rejects.toMatchObject({ status: 404 });
			expect((await mine.load(pageEvent({ slug: '', userId: robin.id })))!).toMatchObject({
				organisations: [],
				competitions: [{ slug: comp.slug, owner: 'Påhittade samarbetet' }]
			});
			expect(await db.select().from(schema.competitionMember).where(eq(schema.competitionMember.competitionId, comp.id))).toMatchObject([
				{ userId: robin.id, role: 'owner' }
			]);
		});

		it('whoever added them, and themselves', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			await expect(act(robin, id, 'remove', { representative: await rowId(id, robin) })).rejects.toMatchObject(LEFT);
			expect(await numbers(id)).toEqual([kim.no]);
			await act(kim, id, 'add', { memberNo: robin.no });
			await act(robin, id, 'remove', { representative: await rowId(id, kim) });
			expect(await numbers(id)).toEqual([robin.no]);
		});

		it('but not themselves when nobody else can log in: it says why', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, unusedMemberNo(), robin);
			await suspend(robin);
			const representative = await rowId(id, kim);
			expect(await act(kim, id, 'remove', { representative })).toEqual(refusal('representative', /enda.*logga in/));
			expect(await numbers(id)).toHaveLength(3);
			expect((await page(kim, id)).representatives.map((r) => [r.name, r.suspended])).toEqual([
				['Kim Påhittad', false],
				[null, false],
				['Robin Påhittad', true]
			]);
			expect(await listAudit({ organisationId: id })).toEqual([]);
			await suspend(robin, false);
			await expect(act(kim, id, 'remove', { representative })).rejects.toMatchObject(LEFT);
		});

		it('somebody who is no longer there, or who represents another organisation: it says so', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const [id, other] = [await organisation(kim), await organisation(robin)];
			for (const representative of ['', 'x', crypto.randomUUID(), await rowId(other, robin)])
				expect(await act(kim, id, 'remove', { representative })).toEqual(refusal('representative', 'inte längre'));
			expect(await numbers(other)).toEqual([robin.no]);
		});
	});

	describe('at the same moment', () => {
		it('two who remove each other: only one succeeds', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const [k, r] = [await rowId(id, kim), await rowId(id, robin)];
			const ends = await inTurn(
				whenReadingWhoRepresents(robin),
				() => act(kim, id, 'remove', { representative: r }),
				() => act(robin, id, 'remove', { representative: k })
			);
			expect(ends).toEqual([
				{ status: 'fulfilled', value: expect.objectContaining({ ok: true }) },
				{ status: 'rejected', reason: GONE }
			]);
			expect(await numbers(id)).toEqual([kim.no]);
		});

		it('two who remove themselves: one is left', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const [k, r] = [await rowId(id, kim), await rowId(id, robin)];
			const ends = await inTurn(
				whenReadingWhoRepresents(robin),
				() => act(kim, id, 'remove', { representative: k }),
				() => act(robin, id, 'remove', { representative: r })
			);
			expect(ends).toEqual([
				{ status: 'rejected', reason: expect.objectContaining(LEFT) },
				{ status: 'fulfilled', value: refusal('representative', 'enda') }
			]);
			expect(await numbers(id)).toEqual([robin.no]);
		});

		it('one who leaves while the other is being suspended: the suspension counts', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const representative = await rowId(id, kim);
			const [end] = await inTurn(suspending(robin.id), () => act(kim, id, 'remove', { representative }));
			expect(end).toEqual({ status: 'fulfilled', value: refusal('representative', 'enda') });
			expect(await numbers(id)).toEqual([kim.no, robin.no]);
		});

		it('one who is suspended while they add or remove somebody: nothing is changed', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin);
			const representative = await rowId(id, robin);
			const ends = await inTurn(
				suspending(kim.id),
				() => act(kim, id, 'remove', { representative }),
				() => act(kim, id, 'add', { memberNo: unusedMemberNo() })
			);
			expect(ends).toEqual([
				{ status: 'rejected', reason: GONE },
				{ status: 'rejected', reason: GONE }
			]);
			expect(await numbers(id)).toEqual([kim.no, robin.no]);
		});

		it('one whose suspension came first: nothing is changed', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim, unusedMemberNo());
			const ends = await inTurn(
				(tx) => holdAccount(tx, kim.id),
				() => suspend(kim),
				() => act(kim, id, 'add', { memberNo: unusedMemberNo() })
			);
			expect(ends).toMatchObject([{ status: 'fulfilled' }, { status: 'rejected', reason: { status: 404 } }]);
			expect(await numbers(id)).toHaveLength(2);
		});

		it('two site admins who remove the last two: one is left', async () => {
			const [a, b] = [await logIn('Kim Påhittad'), unusedMemberNo()];
			const id = await organisation(a, b);
			const [first, second] = [await rowId(id, a), await rowId(id, b)];
			const ends = await inTurn(
				whenReadingWhoRepresents(a),
				() => adminAct(id, 'remove', { representative: first }),
				() => adminAct(id, 'remove', { representative: second })
			);
			expect(ends).toEqual([
				{ status: 'fulfilled', value: expect.objectContaining({ ok: true }) },
				{ status: 'fulfilled', value: refusal('representative', 'minst en') }
			]);
			expect(await numbers(id)).toEqual([b]);
		});

		it('says that many are saving when it has to wait too long', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim);
			await db.transaction(async (tx) => {
				await holdingOrganisation(id)(tx);
				await expect(act(kim, id, 'add', { memberNo: unusedMemberNo() })).rejects.toMatchObject({ status: 503, body: { message: BUSY } });
			});
		}, 20_000);
	});

	it('somebody who doesn’t represent the organisation finds nothing there, and changes nothing by hand', async () => {
		const [kim, robin, other] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad'), await logIn('Olivia Påhittad')];
		const id = await organisation(kim, robin);
		await organisation(other);
		const representative = await rowId(id, robin);
		const siteAdminOnAPageNotTheirs = admin;
		for (const who of [other, siteAdminOnAPageNotTheirs]) {
			const answers = [id, crypto.randomUUID(), '3000001'].map((x) => page(who, x).catch((e) => e));
			const [there, notThere, noId] = await Promise.all(answers);
			expect(there).toMatchObject({ status: 404 });
			expect(notThere).toEqual(there);
			expect(noId).toEqual(there);
			await expect(act(who, id, 'add', { memberNo: who.no })).rejects.toEqual(there);
			await expect(act(who, id, 'remove', { representative })).rejects.toEqual(there);
		}
		await expect(page(null, id)).rejects.toMatchObject({ status: 303, location: expect.stringContaining('/login') });
		await expect(act(null, id, 'remove', { representative })).rejects.toMatchObject({ status: 303 });
		expect(await numbers(id)).toEqual([kim.no, robin.no]);
	});

	it('the list of competitions leads to the page, also without any competitions', async () => {
		const kim = await logIn('Kim Påhittad');
		const id = await organisation(kim);
		await organisation(unusedMemberNo());
		expect((await mine.load(pageEvent({ slug: '', userId: kim.id })))!).toMatchObject({
			competitions: [],
			organisations: [{ id, name: 'Påhittade samarbetet' }]
		});
	});

	describe('a site admin', () => {
		it('adds and removes, with a reason', async () => {
			const no = unusedMemberNo();
			const id = await organisation(no);
			const robin = await logIn('Robin Påhittad');
			expect(await adminAct(id, 'add', { memberNo: robin.no })).toMatchObject({ ok: true });
			expect(await adminAct(id, 'remove', { representative: await rowId(id, robin) })).toMatchObject({ ok: true });
			expect(await numbers(id)).toEqual([no]);
			const representative = await rowId(id, no);
			expect(await adminAct(id, 'remove', { representative })).toEqual(refusal('representative', 'minst en'));
			expect(await listAudit({ organisationId: id })).toMatchObject([
				{ action: 'organisation.representative_remove', actorKind: 'site_admin', reason: REASON, subjectName: 'Robin Påhittad' },
				{ action: 'organisation.representative_add', actorKind: 'site_admin', reason: REASON, subjectName: 'Robin Påhittad' }
			]);
		});

		it('is refused without a reason, or with somebody’s member number in it', async () => {
			const [kim, wrong, next] = [await logIn('Kim Påhittad'), unusedMemberNo(), unusedMemberNo()];
			const id = await organisation(kim, wrong);
			const representative = await rowId(id, wrong);
			const spaced = (no: string) => no.replace(/(\d{3})(?=\d)/g, '$1 ');
			for (const reason of ['', 'kort', `Skrev fel: ${wrong}`, `Skrev ${spaced(next)} fel`, `Bett av ${spaced(kim.no)} om det`, 'Det är 100512-1234']) {
				for (const r of [await adminAct(id, 'add', { memberNo: next, reason }), await adminAct(id, 'remove', { representative, reason })])
					expect(r).toMatchObject({ status: 400, data: { errors: { reason: expect.any(String) } } });
			}
			const tooShortToBeRecognised = String(randomInt(300, 999));
			made.memberNos.push(tooShortToBeRecognised);
			const few = await organisation(kim, tooShortToBeRecognised);
			expect(
				await adminAct(few, 'remove', { representative: await rowId(few, tooShortToBeRecognised), reason: `Numret ${tooShortToBeRecognised} var fel` })
			).toEqual(refusal('reason', 'medlemsnummer'));
			expect(await numbers(id)).toEqual([kim.no, wrong]);
			expect(await listAudit({ organisationId: id })).toEqual([]);
		});

		it('is refused when they are no longer a site admin at the moment it is saved', async () => {
			const before = await logIn('Före Detta');
			const id = await organisation(unusedMemberNo());
			await expect(adminAct(id, 'add', { memberNo: unusedMemberNo() }, before)).rejects.toMatchObject({ status: 404 });
			expect(await numbers(id)).toHaveLength(1);
		});

		it('sees the representatives like they do, and what the organisation owns', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const id = await organisation(kim, robin, unusedMemberNo());
			await suspend(robin);
			const owner = { ownerGroupKind: 'organisation' as const, ownerGroupNo: id, ownerGroupName: 'Påhittade samarbetet' };
			const slug = `test-${crypto.randomUUID()}`;
			await db.insert(schema.series).values({ slug: `${slug}-serie`, name: 'Påhittade serien', ...owner });
			await db
				.insert(schema.competition)
				.values({ slug, name: 'Påhittade tävlingen', startDate: '2027-09-18', endDate: '2027-09-18', patrolCodeKey: 'test', ...owner });
			const d = await adminPage(id);
			expect(d.representatives).toEqual((await page(kim, id)).representatives);
			expect(d.owned).toMatchObject({
				competitions: [{ slug, name: 'Påhittade tävlingen' }],
				series: [{ slug: `${slug}-serie`, name: 'Påhittade serien' }]
			});
			expect((await adminPage(await organisation(kim))).owned).toEqual({ competitions: [], series: [] });
		});

		it('doesn’t see what a kår with the same number owns', async () => {
			const id = await organisation(unusedMemberNo());
			const owner = { ownerGroupKind: 'kar' as const, ownerGroupNo: id, ownerGroupName: 'Påhittsby scoutkår' };
			const slug = `test-${crypto.randomUUID()}`;
			await db.insert(schema.series).values({ slug: `${slug}-serie`, name: 'Påhittade serien', ...owner });
			await db
				.insert(schema.competition)
				.values({ slug, name: 'Påhittade tävlingen', startDate: '2027-09-18', endDate: '2027-09-18', patrolCodeKey: 'test', ...owner });
			expect((await adminPage(id)).owned).toEqual({ competitions: [], series: [] });
		});

		it('sees which organisations nobody can act for, and why', async () => {
			const [kim, robin] = [await logIn('Kim Påhittad'), await logIn('Robin Påhittad')];
			const waiting = await organisation(unusedMemberNo());
			const suspended = await organisation(robin, unusedMemberNo());
			const fine = await organisation(kim, robin, unusedMemberNo());
			await suspend(robin);
			const { organisations } = (await adminsList.load(pageEvent({ slug: '', userId: admin.id, siteAdmin: true })))!;
			for (const [id, whyNobodyCanAct] of [
				[waiting, 'not logged in'],
				[suspended, 'suspended'],
				[fine, null]
			] as const) {
				expect(organisations.find((o) => o.id === id)).toMatchObject({ whyNobodyCanAct });
				expect((await adminPage(id)).organisation).toMatchObject({ whyNobodyCanAct });
			}
		});

		it('only site admins can use their page, also by hand', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim, unusedMemberNo());
			for (const action of ['add', 'remove'] as const)
				await expect(
					(async () => admins.actions[action](pageEvent({ slug: '', userId: kim.id, params: { id }, form: { memberNo: unusedMemberNo(), reason: REASON } })))()
				).rejects.toMatchObject({ status: 404 });
			for (const gone of [crypto.randomUUID(), 'x'])
				await expect(adminAct(gone, 'add', { memberNo: unusedMemberNo() })).rejects.toMatchObject({
					status: 404,
					body: { message: 'Organisationen finns inte' }
				});
			expect(await numbers(id)).toHaveLength(2);
		});
	});

	describe('the audit log', () => {
		it('says who added and removed whom, and never a number', async () => {
			const kim = await logIn('Kim Påhittad');
			const id = await organisation(kim);
			const [never, later] = [unusedMemberNo(), unusedMemberNo()];
			for (const memberNo of [never, later]) await act(kim, id, 'add', { memberNo });
			expect((await listAudit({ organisationId: id })).map((r) => r.subjectName)).toEqual(Array(2).fill('någon som inte har loggat in'));
			await logIn('Robin Påhittad', later);
			for (const no of [never, later]) await act(kim, id, 'remove', { representative: await rowId(id, no) });
			const log = await listAudit({ organisationId: id });
			expect(log.map((r) => [r.actorName, r.actorKind, r.actionText, r.subjectName])).toEqual([
				['Kim Påhittad', 'user', 'Tog bort en företrädare', 'Robin Påhittad'],
				['Kim Påhittad', 'user', 'Tog bort en företrädare', 'någon som aldrig hade loggat in'],
				['Kim Påhittad', 'user', 'Lade till en företrädare', 'Robin Påhittad'],
				['Kim Påhittad', 'user', 'Lade till en företrädare', 'någon som aldrig hade loggat in']
			]);
			expect(await whereStored(db, never)).toEqual([]);
			expect(await whereStored(db, later)).toEqual(['app_user.member_no']);
		});
	});
});
