/**
 * Integration test against the dev/CI database: a site admin renames an organisation outside Scoutnet, and corrects its
 * number, through its page. All data is invented and removed afterwards (audit rows stay: append-only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { GokappData } from './gokappImport.ts';
import type { CompRow, Tx } from './db/index.ts';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({
	DATABASE_URL: URL_,
	ORIGIN: 'http://localhost',
	GRANT_SIGNING_KEY: undefined,
	OPERATOR_EMAIL: undefined,
	OPERATOR_NAME: undefined
}));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('a site admin corrects an organisation outside Scoutnet (database)', async () => {
	const { randomInt } = await import('node:crypto');
	const { eq, inArray } = await import('drizzle-orm');
	const { db, schema } = await import('./db/index.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { latestSeq } = await import('./changes.ts');
	const { listAudit } = await import('./audit.ts');
	const { writeImport } = await import('./gokappImport.ts');
	const { holding, inTurn } = await import('./testing/atOnce.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { whereStored } = await import('./testing/whereStored.ts');
	const page = await import('../../routes/site-admin/o/[id]/+page.server.ts');
	const list = await import('../../routes/site-admin/o/+page.server.ts');
	const newPage = await import('../../routes/admin/new/+page.server.ts');
	const publicPage = await import('../../routes/t/[slug]/+page.server.ts');
	const overview = await import('../../routes/admin/[slug]/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const next = await import('../../routes/admin/[slug]/next-edition/+page.server.ts');
	const notice = await import('../../routes/personuppgifter/+page.server.ts');

	const OLD = 'Gamla föreningen';
	const NEW = 'Nya föreningen';
	const REASON = 'Föreningen har bytt namn på årsmötet';

	const made = { users: [] as string[], organisations: [] as string[] };
	async function person(): Promise<{ id: string; memberNo: string }> {
		const memberNo = `8${String(randomInt(1e8)).padStart(8, '0')}`;
		const [u] = await db.insert(schema.appUser).values({ memberNo, name: 'Påhittad' }).returning();
		made.users.push(u.id);
		return { id: u.id, memberNo };
	}
	let admin: string;
	beforeAll(async () => {
		admin = (await person()).id;
		await db.insert(schema.siteAdmin).values({ userId: admin, grantedBy: 'cli:test', reason: 'Test' });
	});
	afterAll(async () => {
		const { competition: c, series: s, organisation: o, appUser: u } = schema;
		await db.delete(c).where(inArray(c.createdBy, made.users));
		await db.delete(s).where(inArray(s.createdBy, made.users));
		await db.delete(o).where(inArray(o.id, made.organisations));
		await db.delete(u).where(inArray(u.id, made.users));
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

	/** An organisation with somebody who represents it, and owns what the tests make for it. */
	async function organisation() {
		const who = await person();
		const orgNo = inventedOrgNo();
		const [{ id }] = await db.insert(schema.organisation).values({ name: OLD, orgNo }).returning();
		made.organisations.push(id);
		await db.insert(schema.organisationRepresentative).values({ organisationId: id, memberNo: who.memberNo });
		const owner = { ownerGroupKind: 'organisation' as 'kar' | 'organisation' | null, ownerGroupNo: id, ownerGroupName: OLD };
		return { id, orgNo, owner, key: `organisation:${id}`, who: who.id, memberNo: who.memberNo };
	}
	type O = Awaited<ReturnType<typeof organisation>>;
	const newSlug = () => `corr-${crypto.randomUUID().slice(-12)}`;
	async function competition(o: O, more: Partial<typeof schema.competition.$inferInsert> = {}): Promise<CompRow> {
		const dates = { startDate: '2099-05-16', endDate: '2099-05-16' };
		const [c] = await db
			.insert(schema.competition)
			.values({ slug: newSlug(), name: 'Påhittstävlingen', status: 'live', patrolCodeKey: 'test', createdBy: o.who, ...dates, ...o.owner, ...more })
			.returning();
		await db.insert(schema.competitionMember).values({ competitionId: c.id, userId: o.who, role: 'owner' });
		return c;
	}
	async function series(o: O, more: Partial<typeof schema.series.$inferInsert> = {}) {
		const [s] = await db
			.insert(schema.series)
			.values({ slug: newSlug(), name: 'Påhittsserien', createdBy: o.who, ...o.owner, ...more })
			.returning();
		return s;
	}
	const nameOn = async (table: typeof schema.competition | typeof schema.series, { slug }: { slug: string }) =>
		(await db.select({ name: table.ownerGroupName }).from(table).where(eq(table.slug, slug)))[0]?.name;
	const nameOf = (c: { slug: string }) => nameOn(schema.competition, c);
	const nameOfSeries = (s: { slug: string }) => nameOn(schema.series, s);

	const adminPage = async (id: string) => (await page.load(pageEvent({ slug: '', userId: admin, siteAdmin: true, params: { id } })))!;
	const act = async (action: 'rename' | 'orgNo', id: string, form: Fields, userId = admin) =>
		page.actions[action](pageEvent({ slug: '', userId, siteAdmin: true, params: { id }, form: { reason: REASON, ...form } }));
	const rename = (o: O, closed: 'rename' | 'keep', form: Fields = {}) => act('rename', o.id, { name: NEW, closed, ...form });

	describe('a rename', () => {
		it('is shown for its series and the competitions that aren’t closed: public pages, privacy notice and lists', async () => {
			const o = await organisation();
			const [live, draft, s] = [await competition(o), await competition(o, { status: 'draft' }), await series(o)];
			expect(await rename(o, 'keep')).toMatchObject({ section: 'rename', ok: true });

			for (const { slug } of [live, draft]) expect(await publicPage.load(pageEvent({ slug, userId: o.who }))).toMatchObject({ comp: { organiser: NEW } });
			expect(await publicPage.load(pageEvent({ slug: s.slug, userId: null }))).toMatchObject({ series: { organiser: NEW } });
			expect(await notice.load(pageEvent({ slug: '', userId: null, search: `?t=${live.slug}` }))).toMatchObject({ competition: { organiser: NEW } });
			expect(await newPage.load(pageEvent({ slug: '', userId: o.who }))).toMatchObject({ owners: [{ key: o.key, name: `${NEW} (utanför Scoutnet)` }] });
			expect((await adminPage(o.id)).organisation).toMatchObject({ name: NEW, orgNo: o.orgNo });
			const { organisations } = (await list.load(pageEvent({ slug: '', userId: admin, siteAdmin: true })))!;
			expect(organisations.find((x) => x.id === o.id)?.name).toBe(NEW);
		});

		it.each([
			['rename', NEW],
			['keep', OLD]
		] as const)('with “%s”, closed competitions are called %s, also archived and suspended ones', async (closed, expected) => {
			const o = await organisation();
			const ended = await competition(o, { status: 'closed' });
			const archived = await competition(o, { status: 'closed', anonymisedAt: new Date() });
			const suspended = await competition(o, { suspendedAt: new Date() });
			expect(await rename(o, closed)).toMatchObject({ ok: true });
			expect([await nameOf(ended), await nameOf(archived), await nameOf(suspended)]).toEqual([expected, expected, NEW]);
			expect(await notice.load(pageEvent({ slug: '', userId: null, search: `?t=${ended.slug}` }))).toMatchObject({ competition: { organiser: expected } });
		});

		it('must say what closed competitions are called, and why, and changes nothing until it does', async () => {
			const o = await organisation();
			const c = await competition(o);
			expect(await act('rename', o.id, { name: ' ', reason: 'Kort' })).toMatchObject({
				status: 400,
				data: { section: 'rename', errors: { name: expect.any(String), closed: expect.any(String), reason: expect.stringContaining('minst 10 tecken') } }
			});
			expect(await nameOf(c)).toBe(OLD);
			expect((await adminPage(o.id)).audit).toEqual([]);
		});

		it('refuses a name or a reason with a member number of somebody who represents it, or a personnummer', async () => {
			const o = await organisation();
			for (const [form, field] of [
				[{ name: `Föreningen ${o.memberNo}` }, 'name'],
				[{ name: 'Föreningen 100512-1234' }, 'name'],
				[{ reason: `Enligt ${o.memberNo} på telefon` }, 'reason']
			] as const)
				expect(await rename(o, 'keep', form)).toMatchObject({ status: 400, data: { errors: { [field]: expect.any(String) } } });
			expect((await adminPage(o.id)).organisation.name).toBe(OLD);
		});

		it('leaves kårer and other organisations alone, also with the same name or number', async () => {
			const [o, other] = [await organisation(), await organisation()];
			const kar = { ownerGroupKind: 'kar' } as const;
			const sameNo = [await competition(o, kar), await competition(o, { ...kar, status: 'closed' })];
			const sameName = [
				await competition(other),
				await competition(o, { ...kar, ownerGroupNo: '901' }),
				await competition(o, { ownerGroupKind: null, ownerGroupNo: '901' })
			];
			const theirSeries = [await series(other), await series(o, kar)];
			expect(await rename(o, 'rename')).toMatchObject({ ok: true });
			for (const c of [...sameNo, ...sameName]) expect(await nameOf(c)).toBe(OLD);
			for (const s of theirSeries) expect(await nameOfSeries(s)).toBe(OLD);
			expect((await adminPage(other.id)).organisation.name).toBe(OLD);
		});

		it('tells live screens of the competitions that it changes, and no others', async () => {
			const o = await organisation();
			const [live, ended] = [await competition(o), await competition(o, { status: 'closed' })];
			const before = [await latestSeq(live.id), await latestSeq(ended.id)];
			await rename(o, 'keep');
			expect([await latestSeq(live.id), await latestSeq(ended.id)]).toEqual([before[0] + 1, before[1]]);
		});

		it('is in the audit log with its reason, and how much it changed', async () => {
			const o = await organisation();
			await competition(o);
			await competition(o, { status: 'closed' });
			await series(o);
			await rename(o, 'keep');
			expect(await listAudit({ organisationId: o.id })).toMatchObject([
				{
					actorKind: 'site_admin',
					actionText: 'Bytte namn på organisationen',
					targetName: NEW,
					reason: REASON,
					details: { closed: 'keep', competitions: 1, series: 1 }
				}
			]);
		});

		it('to the present name is refused, unless something it owns has another one', async () => {
			const o = await organisation();
			const ended = await competition(o, { status: 'closed' });
			await rename(o, 'keep');
			expect(await rename(o, 'keep')).toMatchObject({ status: 400, data: { errors: { name: 'Organisationen heter redan så.' } } });
			expect(await rename(o, 'rename')).toMatchObject({ ok: true });
			expect(await nameOf(ended)).toBe(NEW);
		});

		it('finds what the organisation owns also when its address is typed in capitals', async () => {
			const o = await organisation();
			const c = await competition(o);
			expect(await act('rename', o.id.toUpperCase(), { name: NEW, closed: 'keep' })).toMatchObject({ ok: true });
			expect(await nameOf(c)).toBe(NEW);
		});

		it('can only be made by a site admin, and not by one who was until a moment ago', async () => {
			const o = await organisation();
			await expect(act('rename', o.id, { name: NEW, closed: 'keep' }, o.who)).rejects.toMatchObject({ status: 404 });
			for (const id of ['x', crypto.randomUUID()])
				await expect(act('rename', id, { name: NEW, closed: 'keep' })).rejects.toMatchObject({ status: 404, body: { message: 'Organisationen finns inte' } });
			expect((await adminPage(o.id)).organisation.name).toBe(OLD);
		});
	});

	describe('a closed competition that kept the old name', () => {
		const basics = (o: O, more: Fields = {}): Fields => ({ name: 'Påhittstävlingen', date: '2099-05-16', owner: o.key, ownerWhenLoaded: o.key, ...more });
		async function keptOldName() {
			const o = await organisation();
			const c = await competition(o, { status: 'closed' });
			await rename(o, 'keep');
			return { o, c };
		}

		it('keeps it when its settings are saved, with or without the choice in the form', async () => {
			const { o, c } = await keptOldName();
			for (const form of [basics(o, { location: 'Skogen' }), { name: 'Påhittstävlingen', date: '2099-05-16', location: 'Skogen' }]) {
				await settings.actions.basics(pageEvent({ slug: c.slug, userId: o.who, form }));
				const [saved] = await db.select().from(schema.competition).where(eq(schema.competition.id, c.id));
				expect(saved).toMatchObject({ location: 'Skogen', ...o.owner });
			}
		});

		it('gives next year’s competition, and the series it gets, the present name', async () => {
			const { o, c } = await keptOldName();
			const made = await nextYear(o, c);
			expect([await nameOf(made), await nameOfSeries(await seriesOfSlug(made.slug))]).toEqual([NEW, NEW]);
			expect(await nameOf(c)).toBe(OLD);
		});
	});

	async function redirected(action: Promise<unknown>) {
		await expect(action).rejects.toMatchObject({ status: 303 });
	}
	async function nextYear(o: O, from: { slug: string }) {
		const slug = `${from.slug}-nasta`;
		await redirected((async () => next.actions.default(pageEvent({ slug: from.slug, userId: o.who, form: { name: 'Nästa', slug, date_0: '2100-05-15' } })))());
		return { slug };
	}
	async function create(o: O, slug: string) {
		const inSeries = { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${slug}-serie` };
		const form = { name: 'Påhittstävlingen', slug, date: '2099-05-16', stations: '1', track: 'Spårare', owner: o.key, ...inSeries };
		await redirected((async () => newPage.actions.default(pageEvent({ slug: '', userId: o.who, form })))());
	}
	async function seriesOfSlug(slug: string) {
		const [{ s }] = await db
			.select({ s: schema.series })
			.from(schema.competition)
			.innerJoin(schema.series, eq(schema.series.id, schema.competition.seriesId))
			.where(eq(schema.competition.slug, slug));
		return s;
	}

	describe('at the same time as a rename', () => {
		const holdingOrganisation = (o: O) => (tx: Tx) => tx.select().from(schema.organisation).where(eq(schema.organisation.id, o.id)).for('update');
		const fulfilled = (results: PromiseSettledResult<unknown>[]) =>
			expect(results.map((r) => (r.status === 'rejected' ? r.reason : r.status))).toEqual(results.map(() => 'fulfilled'));
		/** Runs `what` and a rename when somebody lets go of what they both need, in one order and then the other. */
		async function inBothOrders(
			hold: (o: O, c: CompRow) => (tx: Tx) => Promise<unknown>,
			what: (o: O, c: CompRow) => Promise<unknown>,
			check: (o: O, c: CompRow) => Promise<void>,
			status: CompRow['status'] = 'live',
			closed: 'rename' | 'keep' = 'keep'
		) {
			for (const renameFirst of [true, false]) {
				const o = await organisation();
				const c = await competition(o, { status });
				const renaming = async () => expect(await rename(o, closed)).toMatchObject({ ok: true });
				const other = () => what(o, c);
				fulfilled(await inTurn(hold(o, c), ...(renameFirst ? [renaming, other] : [other, renaming])));
				await check(o, c);
			}
		}

		it('a competition created with a new series gets the new name', async () => {
			await inBothOrders(
				holdingOrganisation,
				(o, c) => create(o, `${c.slug}-ny`),
				async (_, c) => {
					expect([await nameOf({ slug: `${c.slug}-ny` }), await nameOfSeries({ slug: `${c.slug}-ny-serie` })]).toEqual([NEW, NEW]);
				}
			);
		});

		const nextYearHasNewName = async (_: O, c: CompRow) => {
			const slug = `${c.slug}-nasta`;
			expect([await nameOf({ slug }), await nameOfSeries(await seriesOfSlug(slug))]).toEqual([NEW, NEW]);
		};
		it.each([
			['waiting for the organisation', holdingOrganisation, 'live'],
			['waiting for the year it is made from', (_: O, c: CompRow) => holding(c.id), 'live'],
			['from a closed one that keeps the old name, waiting for the organisation', holdingOrganisation, 'closed'],
			['from a closed one that keeps the old name, waiting for it', (_: O, c: CompRow) => holding(c.id), 'closed']
		] as const)('next year’s competition and its series get the new name, %s', async (_, hold, status) => {
			await inBothOrders(hold, nextYear, nextYearHasNewName, status);
		});

		it('a competition that changes to the organisation in its settings gets the new name', async () => {
			const kar = { ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' } as const;
			for (const renameFirst of [true, false]) {
				const o = await organisation();
				const c = await competition(o, kar);
				const form = { name: 'Påhittstävlingen', date: '2099-05-16', owner: o.key, ownerWhenLoaded: 'kar:901' };
				const save = async () => void (await settings.actions.basics(pageEvent({ slug: c.slug, userId: o.who, form })));
				const renaming = async () => expect(await rename(o, 'keep')).toMatchObject({ ok: true });
				fulfilled(await inTurn(holdingOrganisation(o), ...(renameFirst ? [renaming, save] : [save, renaming])));
				expect(await nameOf(c)).toBe(NEW);
			}
		});

		it('saving other settings neither brings the old name back nor is lost', async () => {
			await inBothOrders(
				(_, c) => holding(c.id),
				(o, c) => {
					const form = { name: 'Påhittstävlingen', date: '2099-05-16', location: 'Skogen', owner: o.key, ownerWhenLoaded: o.key };
					return (async () => settings.actions.basics(pageEvent({ slug: c.slug, userId: o.who, form })))();
				},
				async (_, c) => {
					expect((await db.select().from(schema.competition).where(eq(schema.competition.id, c.id)))[0]).toMatchObject({
						ownerGroupName: NEW,
						location: 'Skogen'
					});
				}
			);
		});

		it('a competition that is closed keeps the old name only when it was closed first', async () => {
			for (const closedFirst of [true, false]) {
				const o = await organisation();
				const c = await competition(o);
				const close = () => (async () => overview.actions.status(pageEvent({ slug: c.slug, userId: o.who, form: { to: 'closed' } })))();
				const renaming = async () => expect(await rename(o, 'keep')).toMatchObject({ ok: true });
				fulfilled(await inTurn(holding(c.id), ...(closedFirst ? [close, renaming] : [renaming, close])));
				expect(await nameOf(c)).toBe(closedFirst ? OLD : NEW);
			}
		});

		it('an imported year gets the new name', async () => {
			const nothing: GokappData = { configName: 'Påhittade', tracks: [], stations: [], stationTracks: [], patrols: [], scores: [] };
			for (const renameFirst of [true, false]) {
				const o = await organisation();
				const s = await series(o);
				const client = postgres(URL_!, { max: 1, onnotice: () => {} });
				const slug = `${s.slug}-2023`;
				const year = { series: s.slug, year: 2023, slug, date: '2023-05-13', ownerMemberNo: o.memberNo, withTimes: true, operator: 'cli:test' };
				const renaming = async () => expect(await rename(o, 'rename')).toMatchObject({ ok: true });
				const importing = () => writeImport(client, nothing, year);
				try {
					fulfilled(await inTurn(holdingOrganisation(o), ...(renameFirst ? [renaming, importing] : [importing, renaming])));
				} finally {
					await client.end();
				}
				expect(await nameOf({ slug })).toBe(NEW);
			}
		});

		it('another rename leaves everything with the same name: that of the last', async () => {
			const o = await organisation();
			const [c, s] = [await competition(o), await series(o)];
			fulfilled(
				await inTurn(
					holding(c.id),
					() => rename(o, 'keep', { name: 'Först' }),
					() => rename(o, 'keep', { name: 'Sist' })
				)
			);
			expect([(await adminPage(o.id)).organisation.name, await nameOf(c), await nameOfSeries(s)]).toEqual(['Sist', 'Sist', 'Sist']);
		});

		it('much else gets done, without a deadlock, and nothing keeps the old name', async () => {
			const o = await organisation();
			const comps = await Promise.all(['Alfa', 'Beta', 'Gamma', 'Delta'].map((name) => competition(o, { name: `${name} ${o.id}`, createdBy: admin })));
			const renames = ['Ett', 'Två', 'Tre'].map((name) => rename(o, 'rename', { name }));
			const results = await Promise.allSettled([
				...comps.map((c) => nextYear(o, c)),
				...renames,
				create(o, `${comps[0].slug}-ny`),
				page.actions.add(
					pageEvent({ slug: '', userId: admin, siteAdmin: true, params: { id: o.id }, form: { memberNo: (await person()).memberNo, reason: REASON } })
				)
			]);
			fulfilled(results);
			for (const r of await Promise.all(renames)) expect(r).toMatchObject({ ok: true });
			const { organisation: last, owned } = await adminPage(o.id);
			expect([owned.competitions.length, owned.series.length]).toEqual([9, 5]);
			for (const x of owned.competitions) expect(await nameOf(x)).toBe(last.name);
			for (const x of owned.series) expect(await nameOfSeries(x)).toBe(last.name);
		});
	});

	describe('a corrected number', () => {
		const correct = (o: O, orgNo: string, form: Fields = {}) => act('orgNo', o.id, { orgNo, ...form });
		const numberOf = async (o: O) => (await adminPage(o.id)).organisation.orgNo;

		it('is saved with or without a hyphen, and changes neither what the organisation owns nor who represents it', async () => {
			const o = await organisation();
			const [c, s] = [await competition(o), await series(o)];
			const before = await adminPage(o.id);
			const orgNo = inventedOrgNo();
			expect(await correct(o, `${orgNo.slice(0, 6)}-${orgNo.slice(6)}`)).toMatchObject({ section: 'orgNo', ok: true });
			const after = await adminPage(o.id);
			expect(after.organisation).toEqual({ ...before.organisation, orgNo });
			expect([after.owned, after.representatives]).toEqual([before.owned, before.representatives]);
			for (const [table, { slug }] of [[schema.competition, c] as const, [schema.series, s] as const]) {
				const [row] = await db.select().from(table).where(eq(table.slug, slug));
				expect(row).toMatchObject(o.owner);
			}
		});

		it('frees the old number for another organisation', async () => {
			const [o, other] = [await organisation(), await organisation()];
			await correct(o, inventedOrgNo());
			expect(await correct(other, o.orgNo)).toMatchObject({ ok: true });
		});

		it('is refused when it isn’t possible, or already used, and is then neither stored nor logged', async () => {
			const [o, other] = [await organisation(), await organisation()];
			const wrongDigit = o.orgNo.slice(0, 9) + ((Number(o.orgNo[9]) + 1) % 10);
			for (const [orgNo, why] of [
				['', /tio siffror/],
				[wrongDigit, /någon siffra är fel/],
				['100512-1234', /inget organisationsnummer/],
				[other.orgNo, /^Det finns redan en organisation med det numret\.$/],
				[o.orgNo, /har redan det numret/]
			] as const)
				expect(await correct(o, orgNo)).toMatchObject({ status: 400, data: { section: 'orgNo', errors: { orgNo: expect.stringMatching(why) } } });
			expect(await numberOf(o)).toBe(o.orgNo);
			expect(await whereStored(db, wrongDigit)).toEqual([]);
			expect(await whereStored(db, other.orgNo)).toEqual(['organisation.org_no']);
			expect((await adminPage(o.id)).audit).toEqual([]);
		});

		it('requires a reason, without member numbers but with the new number if it is there', async () => {
			const o = await organisation();
			const orgNo = inventedOrgNo();
			for (const reason of ['', 'Kort', `Enligt ${o.memberNo} på telefon`])
				expect(await correct(o, orgNo, { reason })).toMatchObject({ status: 400, data: { errors: { reason: expect.any(String) } } });
			expect(await correct(o, orgNo, { reason: `Det ska vara ${orgNo}` })).toMatchObject({ ok: true });
		});

		it('is in the audit log, without the numbers', async () => {
			const o = await organisation();
			const orgNo = inventedOrgNo();
			await correct(o, orgNo);
			expect((await adminPage(o.id)).audit).toMatchObject([
				{ actorKind: 'site_admin', actionText: 'Rättade organisationsnumret', reason: REASON, details: {} }
			]);
			expect(await whereStored(db, orgNo)).toEqual(['organisation.org_no']);
			expect(await whereStored(db, o.orgNo)).toEqual([]);
		});

		it('can only be made by a site admin, for an organisation that there is', async () => {
			const o = await organisation();
			await expect(act('orgNo', o.id, { orgNo: inventedOrgNo() }, o.who)).rejects.toMatchObject({ status: 404 });
			for (const id of ['x', crypto.randomUUID()]) await expect(act('orgNo', id, { orgNo: inventedOrgNo() })).rejects.toMatchObject({ status: 404 });
			expect(await numberOf(o)).toBe(o.orgNo);
		});

		it('is given to one only when two are corrected to it, or one is added with it, at the same time', async () => {
			const add = async (orgNo: string) => {
				try {
					return await list.actions.add(
						pageEvent({ slug: '', userId: admin, siteAdmin: true, form: { name: OLD, orgNo, memberNo: (await person()).memberNo, reason: REASON } })
					);
				} catch (e) {
					made.organisations.push((e as { location: string }).location.split('/').at(-1)!);
					return { ok: true };
				}
			};
			const taken = { status: 400, data: { errors: { orgNo: 'Det finns redan en organisation med det numret.' } } };
			for (let n = 0; n < 5; n++) {
				const [one, two] = [await organisation(), await organisation()];
				const orgNo = inventedOrgNo();
				const answers = await Promise.all([correct(one, orgNo), correct(two, orgNo), add(orgNo)]);
				expect(answers.filter((r) => 'ok' in r!)).toHaveLength(1);
				expect(answers.filter((r) => !('ok' in r!))).toMatchObject([taken, taken]);
				expect(await db.$count(schema.organisation, eq(schema.organisation.orgNo, orgNo))).toBe(1);
			}
		});
	});
});
