/**
 * Integration test against the dev/CI database: a site admin renames an organisation outside Scoutnet, corrects its
 * number, stops it and opens it again, through its page. All data is invented and removed afterwards (audit rows stay: append-only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { GokappData } from './gokappImport.ts';
import type { CompRow } from './db/index.ts';
import type { OrganisationChangeKind } from './organisations.ts';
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
	const { holding, holdingOrganisation, inTurn } = await import('./testing/atOnce.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { whereStored } = await import('./testing/whereStored.ts');
	const page = await import('../../routes/site-admin/o/[id]/+page.server.ts');
	const list = await import('../../routes/site-admin/o/+page.server.ts');
	const newPage = await import('../../routes/admin/new/+page.server.ts');
	const publicPage = await import('../../routes/t/[slug]/+page.server.ts');
	const overview = await import('../../routes/admin/[slug]/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const next = await import('../../routes/admin/[slug]/next-edition/+page.server.ts');
	const adminCompetition = await import('../../routes/site-admin/c/[slug]/+page.server.ts');
	const theirPage = await import('../../routes/admin/o/[id]/+page.server.ts');
	const mine = await import('../../routes/admin/+page.server.ts');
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
	const act = async (action: OrganisationChangeKind, id: string, form: Fields, userId = admin) =>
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

		it.each([
			['keep', 0],
			['rename', 1]
		] as const)('with “%s”, tells live screens of the competitions that it changes, and no others', async (closed, changesOfClosed) => {
			const o = await organisation();
			const [live, ended] = [await competition(o), await competition(o, { status: 'closed' })];
			const before = [await latestSeq(live.id), await latestSeq(ended.id)];
			await rename(o, closed);
			expect([await latestSeq(live.id), await latestSeq(ended.id)]).toEqual([before[0] + 1, before[1] + changesOfClosed]);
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

		it('keeps it when it is opened again, until the site admin saves the present name once more', async () => {
			const { o, c } = await keptOldName();
			await overview.actions.status(pageEvent({ slug: c.slug, userId: o.who, form: { to: 'live' } }));
			expect(await publicPage.load(pageEvent({ slug: c.slug, userId: null }))).toMatchObject({ comp: { status: 'live', organiser: OLD } });
			expect(await rename(o, 'keep')).toMatchObject({ ok: true });
			expect(await publicPage.load(pageEvent({ slug: c.slug, userId: null }))).toMatchObject({ comp: { organiser: NEW } });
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

	const inKar = (userId: string) =>
		db
			.update(schema.appUser)
			.set({ groups: [{ groupNo: '901', name: 'Påhittsby scoutkår' }] as never })
			.where(eq(schema.appUser.id, userId));

	interface Turns {
		hold?: (o: O, c: CompRow) => Parameters<typeof inTurn>[0];
		change: (o: O) => Promise<unknown>;
		what: (o: O, c: CompRow) => Promise<unknown>;
		check: (r: { changeFirst: boolean; o: O; c: CompRow; answer: PromiseSettledResult<unknown> }) => Promise<void>;
		comp?: Partial<CompRow>;
	}
	async function inBothOrders({ hold = (o) => holdingOrganisation(o.id), change, what, check, comp }: Turns) {
		for (const changeFirst of [true, false]) {
			const o = await organisation();
			await inKar(o.who);
			const c = await competition(o, comp);
			const [changing, other] = [() => change(o), () => what(o, c)];
			const answers = await inTurn(hold(o, c), ...(changeFirst ? [changing, other] : [other, changing]));
			const [changed, answer] = changeFirst ? answers : answers.toReversed();
			expect(changed).toMatchObject({ status: 'fulfilled', value: { ok: true } });
			await check({ changeFirst, o, c, answer });
		}
	}

	describe('at the same time as a rename', () => {
		const fulfilled = (results: PromiseSettledResult<unknown>[]) =>
			expect(results.map((r) => (r.status === 'rejected' ? r.reason : r.status))).toEqual(results.map(() => 'fulfilled'));
		const withRename = ({ check, ...turns }: Omit<Turns, 'change'>) =>
			inBothOrders({
				...turns,
				change: (o) => rename(o, 'keep'),
				check: async (r) => {
					fulfilled([r.answer]);
					await check(r);
				}
			});

		it('a competition created with a new series gets the new name', async () => {
			await withRename({
				what: (o, c) => create(o, `${c.slug}-ny`),
				check: async ({ c }) => {
					expect([await nameOf({ slug: `${c.slug}-ny` }), await nameOfSeries({ slug: `${c.slug}-ny-serie` })]).toEqual([NEW, NEW]);
				}
			});
		});

		const nextYearHasNewName = async ({ c }: { c: CompRow }) => {
			const slug = `${c.slug}-nasta`;
			expect([await nameOf({ slug }), await nameOfSeries(await seriesOfSlug(slug))]).toEqual([NEW, NEW]);
		};
		it.each([
			['waiting for the organisation', (o: O) => holdingOrganisation(o.id), 'live'],
			['waiting for the year it is made from', (_: O, c: CompRow) => holding(c.id), 'live'],
			['from a closed one that keeps the old name, waiting for the organisation', (o: O) => holdingOrganisation(o.id), 'closed'],
			['from a closed one that keeps the old name, waiting for it', (_: O, c: CompRow) => holding(c.id), 'closed']
		] as const)('next year’s competition and its series get the new name, %s', async (_, hold, status) => {
			await withRename({ hold, what: nextYear, check: nextYearHasNewName, comp: { status } });
		});

		it('a competition that changes to the organisation in its settings gets the new name', async () => {
			await withRename({
				comp: { ownerGroupKind: 'kar', ownerGroupNo: '901', ownerGroupName: 'Påhittsby scoutkår' },
				what: async (o, c) => {
					const form = { name: 'Påhittstävlingen', date: '2099-05-16', owner: o.key, ownerWhenLoaded: 'kar:901' };
					return settings.actions.basics(pageEvent({ slug: c.slug, userId: o.who, form }));
				},
				check: async ({ c }) => expect(await nameOf(c)).toBe(NEW)
			});
		});

		it('saving other settings neither brings the old name back nor is lost', async () => {
			await withRename({
				hold: (_, c) => holding(c.id),
				what: async (o, c) => {
					const form = { name: 'Påhittstävlingen', date: '2099-05-16', location: 'Skogen', owner: o.key, ownerWhenLoaded: o.key };
					return settings.actions.basics(pageEvent({ slug: c.slug, userId: o.who, form }));
				},
				check: async ({ c }) => {
					expect((await db.select().from(schema.competition).where(eq(schema.competition.id, c.id)))[0]).toMatchObject({
						ownerGroupName: NEW,
						location: 'Skogen'
					});
				}
			});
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
					fulfilled(await inTurn(holdingOrganisation(o.id), ...(renameFirst ? [renaming, importing] : [importing, renaming])));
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

		it('requires a reason, without member numbers but with the wrong and the right number if they are there', async () => {
			const o = await organisation();
			const orgNo = inventedOrgNo();
			for (const reason of ['', 'Kort', `Enligt ${o.memberNo} på telefon`])
				expect(await correct(o, orgNo, { reason })).toMatchObject({ status: 400, data: { errors: { reason: expect.any(String) } } });
			expect(await correct(o, orgNo, { reason: `Det är varken ${o.orgNo} eller ${inventedOrgNo()}` })).toMatchObject({ status: 400 });
			expect(await correct(o, orgNo, { reason: `Det stod ${o.orgNo} men ska vara ${orgNo}` })).toMatchObject({ ok: true });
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

	describe('a stopped organisation', () => {
		const stop = (o: O, form: Fields = {}) => act('stop', o.id, form);
		const reopen = (o: O, form: Fields = {}) => act('open', o.id, form);
		async function stopped() {
			const o = await organisation();
			expect(await stop(o)).toMatchObject({ section: 'stop', ok: true });
			return o;
		}
		const kar = (no: string, name: string) => ({ ownerGroupKind: 'kar', ownerGroupNo: no, ownerGroupName: name }) as const;
		const isStopped = {
			status: 400,
			data: { errors: { owner: `Organisationen ${OLD} är stoppad och kan inte väljas. Välj en annan arrangerande organisation.` } }
		};
		const saved = async (c: { slug: string }) => (await db.select().from(schema.competition).where(eq(schema.competition.slug, c.slug)))[0];
		const exists = async (slug: string) => !!(await saved({ slug }));
		const form = (o: O, slug: string, more: Fields = {}) => ({
			...{ name: 'Påhittstävlingen', slug, date: '2099-05-16', stations: '1', track: 'Spårare', owner: o.key },
			...more
		});
		const post = async (o: O, fields: Fields) => newPage.actions.default(pageEvent({ slug: '', userId: o.who, form: fields }));
		const basics = async (c: { slug: string }, userId: string, more: Fields = {}) =>
			settings.actions.basics(pageEvent({ slug: c.slug, userId, form: { name: 'Påhittstävlingen', date: '2099-05-16', location: 'Skogen', ...more } }));

		it('isn’t in the list for a new competition, and is refused when it is sent anyway, with or without a new series', async () => {
			const o = await stopped();
			expect(await newPage.load(pageEvent({ slug: '', userId: o.who }))).toMatchObject({ owners: [] });
			const slug = newSlug();
			const inSeries = { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${slug}-serie` };
			for (const more of [{}, inSeries]) {
				const answer = await post(o, form(o, slug, { ...more, location: 'Skogen' }));
				expect(answer).toMatchObject({ ...isStopped, data: { ...isStopped.data, values: { name: 'Påhittstävlingen', slug, location: 'Skogen' } } });
			}
			expect(await exists(slug)).toBe(false);
			expect(await nameOfSeries({ slug: inSeries.seriesSlug })).toBeUndefined();
		});

		it('isn’t told of to somebody who doesn’t represent it', async () => {
			const o = await stopped();
			const other = { ...o, who: (await person()).id };
			expect(await post(other, form(o, newSlug()))).toMatchObject({ status: 400, data: { errors: { owner: 'Välj en arrangerande organisation i listan.' } } });
		});

		it('can’t be chosen in the settings of a competition that it doesn’t own, or by a site admin for its owners', async () => {
			const o = await stopped();
			const c = await competition(o, kar('901', 'Påhittsby scoutkår'));
			const loaded = await settings.load(pageEvent({ slug: c.slug, userId: o.who }));
			expect(loaded).toMatchObject({ owners: [{ key: 'kar:901' }] });
			expect(await basics(c, o.who, { owner: o.key, ownerWhenLoaded: 'kar:901' })).toMatchObject(isStopped);
			const onBehalf = pageEvent({ slug: c.slug, userId: admin, siteAdmin: true, form: { owner: o.key, reason: REASON } });
			expect(await adminCompetition.actions.owningOrganisation(onBehalf)).toMatchObject({ status: 400, data: { error: isStopped.data.errors.owner } });
			expect(await saved(c)).toMatchObject({ ...kar('901', 'Påhittsby scoutkår'), location: null });
		});

		it('stays when the settings of its competition are saved, by an owner and by an organiser, and its name is shown', async () => {
			const o = await stopped();
			const c = await competition(o);
			const organiser = (await person()).id;
			await db.insert(schema.competitionMember).values({ competitionId: c.id, userId: organiser, role: 'organiser' });
			expect(await settings.load(pageEvent({ slug: c.slug, userId: o.who }))).toMatchObject({ owner: o.key, owners: [{ key: o.key }] });
			expect(await basics(c, o.who, { owner: o.key, ownerWhenLoaded: o.key })).toMatchObject({ ok: true });
			expect(await basics(c, organiser, { location: 'Ängen' })).toMatchObject({ ok: true });
			expect(await saved(c)).toMatchObject({ ...o.owner, location: 'Ängen' });
			expect(await publicPage.load(pageEvent({ slug: c.slug, userId: null }))).toMatchObject({ comp: { organiser: OLD } });
			expect(await notice.load(pageEvent({ slug: '', userId: null, search: `?t=${c.slug}` }))).toMatchObject({ competition: { organiser: OLD } });
		});

		it('can’t come back to a competition that has changed to another one', async () => {
			const o = await stopped();
			await inKar(o.who);
			const c = await competition(o);
			expect(await basics(c, o.who, { owner: 'kar:901', ownerWhenLoaded: o.key })).toMatchObject({ ok: true });
			expect(await basics(c, o.who, { owner: o.key, ownerWhenLoaded: 'kar:901' })).toMatchObject(isStopped);
		});

		it('is shown as stopped in the site admin’s list and page, and to those who represent it', async () => {
			const o = await stopped();
			const at = { stoppedAt: expect.any(Date) };
			const { organisations } = (await list.load(pageEvent({ slug: '', userId: admin, siteAdmin: true })))!;
			expect(organisations.find((x) => x.id === o.id)).toMatchObject(at);
			expect((await adminPage(o.id)).organisation).toMatchObject(at);
			expect(await theirPage.load(pageEvent({ slug: '', userId: o.who, params: { id: o.id } }))).toMatchObject({ organisation: at });
			expect(await mine.load(pageEvent({ slug: '', userId: o.who }))).toMatchObject({ organisations: [{ id: o.id, stopped: true }] });
		});

		it('can still get another representative, name and number', async () => {
			const o = await stopped();
			const { id: newId, memberNo } = await person();
			const add = pageEvent({ slug: '', userId: o.who, params: { id: o.id }, form: { memberNo } });
			expect(await theirPage.actions.add(add)).toMatchObject({ ok: true });
			expect(await rename(o, 'keep')).toMatchObject({ ok: true });
			expect(await act('orgNo', o.id, { orgNo: inventedOrgNo() })).toMatchObject({ ok: true });
			expect(await newPage.load(pageEvent({ slug: '', userId: newId }))).toMatchObject({ owners: [] });
			await reopen(o);
			expect(await newPage.load(pageEvent({ slug: '', userId: newId }))).toMatchObject({ owners: [{ key: o.key }] });
		});

		it('can be chosen at once by those who represent it when it is opened again', async () => {
			const o = await stopped();
			expect(await reopen(o)).toMatchObject({ section: 'open', ok: true });
			expect(await newPage.load(pageEvent({ slug: '', userId: o.who }))).toMatchObject({ owners: [{ key: o.key }] });
			const slug = newSlug();
			await redirected(post(o, form(o, slug)));
			expect(await saved({ slug })).toMatchObject(o.owner);
			expect((await adminPage(o.id)).organisation.stoppedAt).toBeNull();
		});

		it('is stopped and opened with a reason, which the audit log has', async () => {
			const o = await organisation();
			for (const reason of ['', 'Kort', `Enligt ${o.memberNo} på telefon`])
				expect(await stop(o, { reason })).toMatchObject({ status: 400, data: { section: 'stop', errors: { reason: expect.any(String) } } });
			expect((await adminPage(o.id)).organisation.stoppedAt).toBeNull();
			await stop(o);
			expect(await reopen(o, { reason: '' })).toMatchObject({ status: 400, data: { section: 'open', errors: { reason: expect.any(String) } } });
			await reopen(o);
			expect(await listAudit({ organisationId: o.id })).toMatchObject([
				{ actorKind: 'site_admin', actionText: 'Öppnade organisationen igen', reason: REASON, targetName: OLD },
				{ actorKind: 'site_admin', actionText: 'Stoppade organisationen', reason: REASON, targetName: OLD }
			]);
		});

		it('isn’t stopped again, or opened when it is open, and that isn’t logged', async () => {
			const o = await organisation();
			expect(await reopen(o)).toMatchObject({ status: 400, data: { section: 'open', errors: { state: 'Organisationen är redan öppen.' } } });
			await stop(o);
			const before = await adminPage(o.id);
			expect(await stop(o)).toMatchObject({ status: 400, data: { section: 'stop', errors: { state: 'Organisationen är redan stoppad.' } } });
			const after = await adminPage(o.id);
			expect([after.organisation.stoppedAt, after.audit.length]).toEqual([before.organisation.stoppedAt, 1]);
		});

		it('can only be stopped and opened by a site admin, for an organisation that there is', async () => {
			const o = await organisation();
			for (const action of ['stop', 'open'] as const) {
				await expect(act(action, o.id, {}, o.who)).rejects.toMatchObject({ status: 404 });
				for (const id of ['x', crypto.randomUUID()]) await expect(act(action, id, {})).rejects.toMatchObject({ status: 404 });
			}
		});

		describe('next year’s competition', () => {
			const nextForm = async (o: O, c: { slug: string }) => next.load(pageEvent({ slug: c.slug, userId: o.who }));
			const sendNext = async (o: O, c: { slug: string }, more: Fields = {}) =>
				next.actions.default(pageEvent({ slug: c.slug, userId: o.who, form: { name: 'Nästa', slug: `${c.slug}-nasta`, date_0: '2100-05-15', ...more } }));
			const nextOf = (c: { slug: string }) => saved({ slug: `${c.slug}-nasta` });
			const KAR = kar('901', 'Påhittsby scoutkår');
			const mustChoose = { status: 400, data: { errors: { owner: 'Välj en arrangerande organisation i listan.' } } };

			it('asks nothing when the organisation is open', async () => {
				const o = await organisation();
				const c = await competition(o);
				expect(await nextForm(o, c)).toMatchObject({ askOwner: null });
				await redirected(sendNext(o, c));
				expect(await nextOf(c)).toMatchObject(o.owner);
			});

			it('asks for another owning organisation from the person’s own list, and says which one is stopped', async () => {
				const o = await stopped();
				await inKar(o.who);
				const c = await competition(o);
				expect(await nextForm(o, c)).toMatchObject({ askOwner: { stopped: OLD, choices: [{ key: 'kar:901', name: 'Påhittsby scoutkår' }] } });
				expect(await sendNext(o, c, { name: 'x' })).toMatchObject({
					status: 400,
					data: { errors: { name: expect.any(String), ...mustChoose.data.errors }, values: { name: 'x', dates: ['2100-05-15'] } }
				});
				expect(await sendNext(o, c, { owner: o.key })).toMatchObject(isStopped);
				expect(await sendNext(o, c, { owner: 'kar:902' })).toMatchObject({ ...mustChoose, data: { ...mustChoose.data, values: { owner: 'kar:902' } } });
				expect(await nextOf(c)).toBeUndefined();
				await redirected(sendNext(o, c, { owner: 'kar:901' }));
				expect(await nextOf(c)).toMatchObject(KAR);
				expect(await saved(c)).toMatchObject(o.owner);
			});

			it('can’t be created by somebody with nothing to choose from, and the text says so', async () => {
				const o = await stopped();
				const c = await competition(o);
				expect(await nextForm(o, c)).toMatchObject({ askOwner: { stopped: OLD, choices: [] } });
				expect(await sendNext(o, c)).toMatchObject({
					status: 400,
					data: { errors: { owner: expect.stringMatching(/^Organisationen Gamla föreningen är stoppad.*ingen annan organisation att välja.*kan inte skapas/) } }
				});
				expect(await nextOf(c)).toBeUndefined();
				expect((await saved(c)).seriesId).toBeNull();
			});

			it('from a one-off gives the new series the chosen organisation, and a series that there is keeps its own', async () => {
				const o = await stopped();
				await inKar(o.who);
				const [oneOff, s] = [await competition(o), await series(o)];
				const edition = await competition(o, { seriesId: s.id, editionYear: 2099 });
				for (const c of [oneOff, edition]) await redirected(sendNext(o, c, { owner: 'kar:901' }));
				expect(await seriesOfSlug(oneOff.slug)).toMatchObject(KAR);
				const [kept] = await db.select().from(schema.series).where(eq(schema.series.id, s.id));
				expect([await nextOf(edition), kept]).toMatchObject([KAR, o.owner]);
			});

			it('from one that a kår owns is made as before, also with a series that a stopped organisation owns', async () => {
				const o = await stopped();
				const s = await series(o);
				const c = await competition(o, { ...KAR, seriesId: s.id, editionYear: 2099 });
				expect(await nextForm(o, c)).toMatchObject({ askOwner: null });
				await redirected(sendNext(o, c));
				expect(await nextOf(c)).toMatchObject(KAR);
			});

			it('gets what was chosen when the organisation was opened after the form, and is asked for nothing if that can’t be used', async () => {
				const o = await stopped();
				await inKar(o.who);
				const [c, other] = [await competition(o), await competition(o)];
				await reopen(o);
				await redirected(sendNext(o, c, { owner: 'kar:901', ownerAsked: '1' }));
				expect(await nextOf(c)).toMatchObject(KAR);
				expect(await sendNext(o, other, { owner: 'kar:902', ownerAsked: '1' })).toMatchObject({
					status: 400,
					data: { errors: { owner: expect.stringMatching(/Organisationen Gamla föreningen är öppen igen/) } }
				});
				expect(await nextOf(other)).toBeUndefined();
			});

			it('says that the organisation is open again when the form must be corrected, and then gets it', async () => {
				const o = await stopped();
				await inKar(o.who);
				const c = await competition(o, { ownerGroupName: 'Ännu äldre föreningen' });
				await reopen(o);
				expect(await sendNext(o, c, { name: 'x', owner: 'kar:901', ownerAsked: '1' })).toMatchObject({
					status: 400,
					data: {
						errors: {
							name: expect.any(String),
							owner: 'Organisationen Gamla föreningen är öppen igen, och blir arrangerande organisation om du skapar tävlingen nu.'
						}
					}
				});
				expect(await nextForm(o, c)).toMatchObject({ askOwner: null });
				await redirected(sendNext(o, c));
				expect(await nextOf(c)).toMatchObject(o.owner);
			});

			it('says nothing of the organisation when the form must be corrected but didn’t ask, or when that is a kår', async () => {
				const o = await organisation();
				for (const [owner, sent] of [
					[o.owner, {}],
					[KAR, { owner: 'kar:901', ownerAsked: '1' }]
				] as const) {
					const answer = await sendNext(o, await competition(o, owner), { name: 'x', ...sent });
					expect(answer).toMatchObject({ status: 400, data: { errors: { name: expect.any(String) } } });
					expect(answer).not.toHaveProperty('data.errors.owner');
				}
			});

			it('keeps its owning organisation when a choice is sent that the form didn’t ask for, and always when that is a kår', async () => {
				const o = await organisation();
				await inKar(o.who);
				const otherKar = kar('902', 'Hittepå scoutkår');
				for (const [owner, sent] of [
					[o.owner, { owner: 'kar:901' }],
					[otherKar, { owner: 'kar:901' }],
					[otherKar, { owner: 'kar:901', ownerAsked: '1' }],
					[otherKar, { owner: 'kar:903', ownerAsked: '1' }]
				] as const) {
					const c = await competition(o, owner);
					await redirected(sendNext(o, c, sent));
					expect(await nextOf(c)).toMatchObject(owner);
				}
			});
		});

		describe('at the same time as', () => {
			const withStop = (turns: Omit<Turns, 'change'>) => inBothOrders({ ...turns, change: (o) => stop(o) });
			const refused = { status: 'fulfilled', value: isStopped };
			const created = { status: 'rejected', reason: { status: 303 } };
			const nextFields = (c: CompRow) => ({ name: 'Nästa', slug: `${c.slug}-nasta`, date_0: '2100-05-15' });

			it('a creation with a new series: it is either made first, or refused with nothing made', async () => {
				await withStop({
					what: (o, c) => post(o, form(o, `${c.slug}-ny`, { seriesMode: 'new', seriesName: 'Påhittsserien', seriesSlug: `${c.slug}-ny-serie` })),
					check: async ({ changeFirst, c, answer }) => {
						expect(answer).toMatchObject(changeFirst ? refused : created);
						expect([await nameOf({ slug: `${c.slug}-ny` }), await nameOfSeries({ slug: `${c.slug}-ny-serie` })]).toEqual(
							changeFirst ? [undefined, undefined] : [OLD, OLD]
						);
					}
				});
			});

			it('a change in the settings', async () => {
				await withStop({
					what: (o, c) => basics(c, o.who, { owner: o.key, ownerWhenLoaded: 'kar:901' }),
					check: async ({ changeFirst, o, c, answer }) => {
						expect(answer).toMatchObject(changeFirst ? refused : { value: { ok: true } });
						expect(await saved(c)).toMatchObject(changeFirst ? { ...kar('901', 'Påhittsby scoutkår'), location: null } : { ...o.owner, location: 'Skogen' });
					},
					comp: kar('901', 'Påhittsby scoutkår')
				});
			});

			it('a change by another site admin for the owners', async () => {
				await withStop({
					what: async (o, c) =>
						adminCompetition.actions.owningOrganisation(pageEvent({ slug: c.slug, userId: admin, siteAdmin: true, form: { owner: o.key, reason: REASON } })),
					check: async ({ changeFirst, o, c, answer }) => {
						expect(answer).toMatchObject({ value: changeFirst ? { status: 400, data: { error: isStopped.data.errors.owner } } : { ok: true } });
						expect(await saved(c)).toMatchObject(changeFirst ? kar('901', 'Påhittsby scoutkår') : o.owner);
					},
					comp: kar('901', 'Påhittsby scoutkår')
				});
			});

			it('next year’s competition from a one-off, whose form didn’t ask: no series is made for a stopped organisation', async () => {
				await withStop({
					what: async (o, c) => next.actions.default(pageEvent({ slug: c.slug, userId: o.who, form: nextFields(c) })),
					check: async ({ changeFirst, c, answer }) => {
						const asked = { status: 400, data: { errors: { owner: 'Välj en arrangerande organisation i listan.' }, values: { name: 'Nästa' } } };
						expect(answer).toMatchObject(changeFirst ? { value: asked } : created);
						expect([await nameOf({ slug: `${c.slug}-nasta` }), (await saved(c)).seriesId === null]).toEqual(changeFirst ? [undefined, true] : [OLD, false]);
					}
				});
			});

			it('the import of an older year to its series, which is made either way', async () => {
				const nothing: GokappData = { configName: 'Påhittade', tracks: [], stations: [], stationTracks: [], patrols: [], scores: [] };
				const client = postgres(URL_!, { max: 1, onnotice: () => {} });
				try {
					await withStop({
						what: async (o, c) => {
							const s = await series(o, { slug: `${c.slug}-serie` });
							const year = {
								series: s.slug,
								year: 2023,
								slug: `${c.slug}-2023`,
								date: '2023-05-13',
								ownerMemberNo: o.memberNo,
								withTimes: true,
								operator: 'cli:test'
							};
							return writeImport(client, nothing, year);
						},
						check: async ({ o, c, answer }) => {
							expect(answer.status).toBe('fulfilled');
							expect(await saved({ slug: `${c.slug}-2023` })).toMatchObject(o.owner);
						}
					});
				} finally {
					await client.end();
				}
			});

			it('another stop: the second is told that it is already stopped, and it is logged once', async () => {
				const o = await organisation();
				const [first, second] = await inTurn(
					holdingOrganisation(o.id),
					() => stop(o),
					() => stop(o)
				);
				expect(first).toMatchObject({ value: { ok: true } });
				expect(second).toMatchObject({ value: { status: 400, data: { errors: { state: 'Organisationen är redan stoppad.' } } } });
				expect((await adminPage(o.id)).audit).toHaveLength(1);
			});

			it('a rename and next year’s with another organisation that is being stopped: nothing deadlocks', async () => {
				const [o, other] = [await organisation(), await organisation()];
				await db.insert(schema.organisationRepresentative).values({ organisationId: other.id, memberNo: o.memberNo });
				const comps = await Promise.all(['Alfa', 'Beta', 'Gamma'].map((name) => competition(o, { name: `${name} ${o.id}` })));
				await stop(o);
				const results = await Promise.allSettled([
					...comps.map(async (c) => next.actions.default(pageEvent({ slug: c.slug, userId: o.who, form: { ...nextFields(c), owner: other.key } }))),
					rename(o, 'keep'),
					rename(other, 'keep'),
					stop(other),
					reopen(o)
				]);
				for (const r of results) expect(r.status === 'rejected' ? r.reason.status : r.status).toEqual(r.status === 'rejected' ? 303 : 'fulfilled');
			});
		});
	});
});
