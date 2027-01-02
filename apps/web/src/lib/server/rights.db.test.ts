/**
 * Integration test against the dev/CI database. Every action on the organisers' and site admins' pages, with and
 * without the right.
 *
 * A NEW ACTION under routes/admin or routes/site-admin, or a method in a +server.ts there: add it to `ACTIONS`, or to
 * `NOTHING_TO_CHECK` with the reason.
 * All data is invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Tx } from './db/index.ts';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';
import { aReason } from './testing/reason.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));
vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(!ok)('rights (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { and, eq, inArray } = await import('drizzle-orm');
	const { randomBytes, randomInt } = await import('node:crypto');
	const { encodePng } = await import('./pngEncode.ts');
	const { DEFAULT_ITEM } = await import('@scouttavling/domain');
	const { listConflicts, listParked } = await import('./reports.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { newWorld } = await import('./testing/writers.ts');
	const { decideConflict, parkReport, submitReport } = await import('./testing/reports.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { inTurn, suspending } = await import('./testing/atOnce.ts');
	const { routeModules } = await import('./testing/routeFiles.ts');

	type Action = (event: ReturnType<typeof pageEvent>) => unknown;
	const actions = new Map<string, Action>();
	const forOrganisersOrSiteAdmins = ([folder]: [string, unknown]) => /^(site-)?admin(\/|$)/.test(folder);
	for (const [folder, page] of [...routeModules<{ actions?: Record<string, Action> }>('+page.server.ts')].filter(forOrganisersOrSiteAdmins))
		for (const [name, action] of Object.entries((await page()).actions ?? {})) actions.set(`${folder} ${name}`, action);
	for (const [folder, endpoint] of [...routeModules<Record<string, Action>>('+server.ts')].filter(forOrganisersOrSiteAdmins))
		for (const [method, handler] of Object.entries(await endpoint()))
			if (['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'fallback'].includes(method)) actions.set(`${folder} ${method}`, handler);

	const made = { users: [] as string[], comps: [] as string[], series: [] as string[], organisations: [] as string[] };
	afterAll(async () => {
		const { competition: c, series: s, organisation: o, appUser: u } = schema;
		if (made.comps.length) await db.delete(c).where(inArray(c.id, made.comps));
		if (made.users.length) await db.delete(c).where(inArray(c.createdBy, made.users));
		if (made.series.length) await db.delete(s).where(inArray(s.id, made.series));
		if (made.organisations.length) await db.delete(o).where(inArray(o.id, made.organisations));
		if (made.users.length) await db.delete(u).where(inArray(u.id, made.users));
	});

	const memberNo = () => `9${randomInt(1e10, 1e11)}`;
	const picture = () => new File([Buffer.from(encodePng(64, 64, () => [0, 54, 96, 255]))], 'bild.png', { type: 'image/png' });

	async function somethingToChangeForEveryAction() {
		const world = await newWorld();
		const { owner, organiser, other } = world;
		const competitionId = world.comp.id;
		const run = randomBytes(5).toString('hex');
		const [series] = await db
			.insert(schema.series)
			.values({ slug: `rights-${run}`, name: 'Påhittade serien' })
			.returning();
		const [organisation] = await db
			.insert(schema.organisation)
			.values({ name: `Påhittad ${run}`, orgNo: inventedOrgNo() })
			.returning();
		const [admin] = await db.insert(schema.appUser).values({ memberNo: memberNo(), name: 'Admin Påhittad' }).returning();
		made.comps.push(competitionId);
		made.series.push(series.id);
		made.organisations.push(organisation.id);
		made.users.push(owner, organiser, other, admin.id);
		await db.insert(schema.siteAdmin).values({ userId: admin.id, grantedBy: 'cli:test', reason: 'Bara ett test' });
		await db
			.update(schema.appUser)
			.set({
				groups: [
					{ groupNo: '1', name: 'Påhittade kåren' },
					{ groupNo: '2', name: 'Annan påhittad kår' }
				]
			})
			.where(eq(schema.appUser.id, owner));
		const otherNo = memberNo();
		await db.update(schema.appUser).set({ memberNo: otherNo }).where(eq(schema.appUser.id, other));
		const representatives = await db
			.insert(schema.organisationRepresentative)
			.values([otherNo, memberNo()].map((no) => ({ organisationId: organisation.id, memberNo: no })))
			.returning();
		const [comp] = await db
			.update(schema.competition)
			.set({ multiDay: true, endDate: '2099-05-17', seriesId: series.id, editionYear: 2099 })
			.where(eq(schema.competition.id, competitionId))
			.returning();
		await db.insert(schema.seriesMember).values([owner, organiser].map((userId) => ({ seriesId: series.id, userId, role: 'owner' as const })));
		const days = await db
			.insert(schema.day)
			.values(['F', 'L', 'S'].map((prefix, i) => ({ competitionId, date: `2099-05-${15 + i}`, name: `Dag ${i + 1}`, prefix, sort: i + 1 })))
			.returning();
		await db.update(schema.station).set({ dayId: days[0].id }).where(eq(schema.station.competitionId, competitionId));
		const [spareTrack] = await db.insert(schema.track).values({ competitionId, name: 'Rover', sort: 2 }).returning();
		const [spareStation] = await db.insert(schema.station).values({ competitionId, name: 'Bäcken', sort: 3, dayId: days[0].id }).returning();
		const [removedMember] = await db
			.insert(schema.memberWithRemoved)
			.values({ patrolId: world.patrols[0].id, firstName: 'Borta', lastName: 'Påhittad', removedAt: new Date(), removedVia: 'organiser' })
			.returning();
		const [invite] = await db
			.insert(schema.invite)
			.values({ competitionId, stationId: world.stations[0], role: 'station_volunteer', secretHash: run, generation: 1 })
			.returning();
		const phones = await db
			.insert(schema.device)
			.values(
				['Anna', 'Erik'].map((displayName) => ({
					competitionId,
					inviteId: invite.id,
					role: 'station_volunteer' as const,
					stationIds: [world.stations[0]],
					displayName,
					publicJwk: {} as JsonWebKey
				}))
			)
			.returning();
		const at = { competitionId, patrolId: world.patrols[0].id, itemId: world.items[0] };
		const report = (phone: number, value: number) => submitReport({ ...at, deviceId: phones[phone].id, raw: { value, style: null } });
		await report(0, 12);
		await report(1, 13);
		const [first] = await listConflicts(competitionId);
		await decideConflict(competitionId, first.id, { use: 'report', deviceId: phones[0].id }, first.seen, { kind: 'hq', userId: owner });
		await report(1, 14);
		const incoming = { type: 'SetScore' as const, reason: 'Påhittad', deviceId: phones[0].id, raw: { value: 3, style: null } };
		await parkReport({ ...at, commandId: crypto.randomUUID(), incoming });
		const [conflict] = await listConflicts(competitionId);
		const [parked] = await listParked(competitionId);
		return {
			...world,
			comp,
			series,
			organisation,
			representative: representatives[0].id,
			admin: admin.id,
			days: days.map((d) => d.id),
			spareTrack: spareTrack.id,
			spareStation: spareStation.id,
			otherNo,
			removedMember: removedMember.id,
			phone: phones[0].id,
			decision: { id: conflict.id, seen: conflict.seen },
			parked: { id: parked.id, seen: parked.seen }
		};
	}
	type W = Awaited<ReturnType<typeof somethingToChangeForEveryAction>>;

	interface Row {
		form?: (w: W) => Fields;
		params?: (w: W) => Record<string, string>;
		insteadOfOwner?: 'organiser';
		closedFirst?: boolean;
		stoppedFirst?: boolean;
	}
	const patrolForm = (number: number) => () => ({
		name: 'Kvar',
		number: String(number),
		status: 'registered',
		statusWas: 'registered',
		memberFirst: 'Alva',
		memberLast: 'Påhittad'
	});
	const station = (w: W) => ({
		id: w.stations[0],
		name: 'Knopar och surrningar',
		customCode: '',
		dayId: w.days[1],
		allTracks: true,
		trackIds: [],
		startable: true,
		items: [{ id: w.items[0], name: 'Knopar', ...DEFAULT_ITEM, min: 0, max: 20, distinctValues: [], countMultiplier: 1, styleMin: 0, styleMax: 5 }]
	});
	const importedPatrol = { action: 'create', patrolName: 'Ny', troop: '', trackText: '', contactName: '', paid: null, patrolId: null };
	const reason = aReason('Ägaren har bett om det');
	const nr101 = () => ({ nr: '101' });
	const newOrganiser = (w: W) => ({ memberNo: w.otherNo, role: 'organiser', reason });
	const otherOwner = (w: W) => ({ userId: w.organiser, role: 'organiser', reason });
	const restorePatrol: Row = { form: (w) => ({ id: w.removed.id }) };
	const restoreMembers: Row = { form: (w) => ({ id: w.removedMember }) };

	const EXPORT = 'admin/[slug]/personuppgifter.json GET';
	const SHOW_YEAR = 'admin/series/[slug] archive';
	const ACTIONS: Record<string, Row> = {
		'admin/[slug] status': { form: () => ({ to: 'draft' }) },
		'admin/[slug]/settings basics': { form: () => ({ name: 'Nytt namn', location: 'Skogen', owner: 'kar:1' }) },
		'admin/[slug]/settings registration': { form: () => ({ registrationOpen: 'on' }) },
		'admin/[slug]/settings days': { form: (w) => ({ [`name_${w.days[0]}`]: 'Fredag' }) },
		'admin/[slug]/settings addDay': {},
		'admin/[slug]/settings removeDay': { form: (w) => ({ id: w.days[2] }) },
		'admin/[slug]/settings tracks': { form: () => ({ newTrack: 'Utmanare' }) },
		'admin/[slug]/settings removeTrack': { form: (w) => ({ id: w.spareTrack }) },
		'admin/[slug]/settings appearance': { form: () => ({ accentColor: '#003660' }) },
		'admin/[slug]/settings upload': { form: () => ({ kind: 'event_logo', file: picture() }) },
		'admin/[slug]/settings removeImage': { form: () => ({ kind: 'cover' }) },
		'admin/[slug]/settings memberAdd': { form: newOrganiser },
		'admin/[slug]/settings memberRole': { form: (w) => ({ userId: w.organiser, role: 'owner' }) },
		'admin/[slug]/settings memberRemove': { form: (w) => ({ userId: w.organiser }) },
		'admin/[slug]/settings memberTransfer': { form: (w) => ({ userId: w.organiser }) },
		'admin/[slug]/settings memberLeave': { insteadOfOwner: 'organiser' },
		'admin/[slug]/results publish': { form: () => ({ on: '1' }) },
		'admin/[slug]/live backup': { form: () => ({ on: '1' }) },
		'admin/[slug]/messages send': { form: () => ({ title: 'Hej', body: 'Hej', audience: 'all' }) },
		'admin/[slug]/invites rotate': { form: (w) => ({ target: w.stations[0] }) },
		'admin/[slug]/invites disconnect': { form: (w) => ({ device: w.phone }) },
		'admin/[slug]/invites lead': { form: (w) => ({ device: w.phone, lead: '1' }) },
		'admin/[slug]/print/volunteers createMissing': {},
		'admin/[slug]/print/leads createMissing': {},
		'admin/[slug]/stations save': { form: (w) => ({ payload: JSON.stringify(station(w)) }) },
		'admin/[slug]/stations create': { form: (w) => ({ dayId: w.days[0] }) },
		'admin/[slug]/stations move': { form: (w) => ({ id: w.stations[0], dir: 'down' }) },
		'admin/[slug]/stations delete': { form: (w) => ({ id: w.spareStation }) },
		'admin/[slug]/distribution save': { form: () => ({ strategy: 'BALANCED', seed: '1' }) },
		'admin/[slug]/conflicts report': { form: (w) => ({ ...w.decision, deviceId: w.phone }) },
		'admin/[slug]/conflicts current': { form: (w) => w.decision },
		'admin/[slug]/conflicts none': { form: (w) => w.decision },
		'admin/[slug]/conflicts useParked': { form: (w) => w.parked },
		'admin/[slug]/conflicts discardParked': { form: (w) => w.parked },
		'admin/[slug]/patrol/[nr] save': { form: (w) => ({ itemId: w.items[1], value: '7', style: '0', baseVersion: '' }), params: nr101 },
		'admin/[slug]/patrols togglePaid': { form: (w) => ({ id: w.patrols[0].id, paid: '1' }) },
		'admin/[slug]/patrols restorePatrol': restorePatrol,
		'admin/[slug]/patrols restoreMembers': restoreMembers,
		'admin/[slug]/patrols/new save': { form: patrolForm(200) },
		'admin/[slug]/patrols/[nr]/edit save': { form: patrolForm(101), params: nr101 },
		'admin/[slug]/patrols/[nr]/edit delete': { params: nr101 },
		'admin/[slug]/patrols/[nr]/edit restoreMembers': { ...restoreMembers, params: nr101 },
		'admin/[slug]/patrols/removed restorePatrol': restorePatrol,
		'admin/[slug]/patrols/removed restoreMembers': restoreMembers,
		'admin/[slug]/patrols/removed deletePatrol': restorePatrol,
		'admin/[slug]/patrols/removed deleteMember': restoreMembers,
		'admin/[slug]/import commit': { form: () => ({ payload: JSON.stringify({ rows: [importedPatrol], createTracks: [] }) }) },
		'admin/[slug]/next-edition default': {
			form: (w) => ({ name: 'Påhittade 2100', slug: `${w.comp.slug}-2100`, date_0: '2100-05-15', date_1: '2100-05-16', date_2: '2100-05-17' })
		},
		'admin/[slug]/anonymise default': { form: (w) => ({ confirm: w.comp.name }), closedFirst: true },
		[EXPORT]: {},
		'admin/series/[slug] appearance': { form: () => ({ accentColor: '#003660' }) },
		'admin/series/[slug] upload': { form: () => ({ kind: 'event_logo', file: picture() }) },
		'admin/series/[slug] removeImage': { form: () => ({ kind: 'cover' }) },
		'admin/series/[slug] classColors': { form: () => ({ class: 'Rover', color_Rover: '#003660' }) },
		[SHOW_YEAR]: { form: (w) => ({ edition: w.comp.slug, show: '0' }) },
		'admin/series/[slug] memberAdd': { form: newOrganiser },
		'admin/series/[slug] memberRole': { form: otherOwner },
		'admin/series/[slug] memberRemove': { form: otherOwner },
		'admin/series/[slug] memberTransfer': { form: otherOwner },
		'admin/series/[slug] memberLeave': {},
		'admin/new default': {
			form: (w) => ({ name: 'Påhittade nya', slug: `${w.comp.slug}-ny`, length: 'one', date: '2099-05-15', owner: 'kar:1', stations: '2', track: 'Spårare' })
		},
		'site-admin/c/[slug] memberAdd': { form: newOrganiser },
		'site-admin/c/[slug] memberRole': { form: (w) => ({ userId: w.organiser, role: 'owner', reason }) },
		'site-admin/c/[slug] memberRemove': { form: otherOwner },
		'site-admin/c/[slug] ownerReplace': { form: (w) => ({ memberNo: w.otherNo, userId: w.owner, reason }) },
		'site-admin/c/[slug] owningOrganisation': { form: () => ({ owner: 'kar:2', reason }) },
		'site-admin/c/[slug] suspend': { form: () => ({ suspend: '1', reason }) },
		'site-admin/c/[slug] access': { form: () => ({ hours: '2', reason }) },
		'site-admin/c/[slug] anonymise': { form: (w) => ({ confirm: w.comp.name, reason }), closedFirst: true },
		'site-admin/s/[slug] memberAdd': { form: newOrganiser },
		'site-admin/s/[slug] memberRole': { form: otherOwner },
		'site-admin/s/[slug] memberRemove': { form: otherOwner },
		'site-admin/s/[slug] ownerReplace': { form: (w) => ({ memberNo: w.otherNo, userId: w.owner, reason }) },
		'site-admin/u/[memberNo] suspend': { form: () => ({ suspend: '1', reason }), params: (w) => ({ memberNo: w.otherNo }) },
		'site-admin/o add': { form: () => ({ name: 'Påhittad förening', orgNo: inventedOrgNo(), memberNo: memberNo(), reason }) },
		'site-admin/o/[id] rename': {
			form: () => ({ name: 'Påhittad med nytt namn', closed: 'keep', reason }),
			params: (w) => ({ id: w.organisation.id })
		},
		'site-admin/o/[id] orgNo': { form: () => ({ orgNo: inventedOrgNo(), reason }), params: (w) => ({ id: w.organisation.id }) },
		'site-admin/o/[id] stop': { form: () => ({ reason }), params: (w) => ({ id: w.organisation.id }) },
		'site-admin/o/[id] open': { form: () => ({ reason }), params: (w) => ({ id: w.organisation.id }), stoppedFirst: true },
		'site-admin/o/[id] add': { form: () => ({ memberNo: memberNo(), reason }), params: (w) => ({ id: w.organisation.id }) },
		'site-admin/o/[id] remove': { form: (w) => ({ representative: w.representative, reason }), params: (w) => ({ id: w.organisation.id }) }
	};
	const NOTHING_TO_CHECK: Record<string, string> = {
		'admin/[slug]/results.csv GET': 'saves nothing: the results, without personal data',
		'admin/[slug]/live ack': 'saves nothing: remembers who has seen an alarm until the server restarts',
		'admin/[slug]/live/paper go': 'saves nothing: leads to the patrol',
		'admin/o/[id] add': 'for those who represent the organisation: representatives.db.test.ts',
		'admin/o/[id] remove': 'for those who represent the organisation: representatives.db.test.ts',
		'site-admin/c/[slug] endAccess': 'gives up the person’s own access'
	};

	it('every action is listed', () => {
		const listed = [...Object.keys(ACTIONS), ...Object.keys(NOTHING_TO_CHECK)];
		expect(listed.toSorted()).toEqual([...actions.keys()].toSorted());
	});

	const isPlatforms = (name: string) => name.startsWith('site-admin/');
	const isSeries = (name: string) => name.startsWith('admin/series/');
	const alsoInASuspendedCompetition = (name: string) => name === EXPORT || (isSeries(name) && name !== SHOW_YEAR);
	const signedIn = (w: W, name: string) => (isPlatforms(name) ? w.admin : w[ACTIONS[name].insteadOfOwner ?? 'owner']);

	async function act(w: W, name: string, userId: string) {
		const { form, params } = ACTIONS[name];
		const { slug } = isSeries(name) || name.startsWith('site-admin/s/') ? w.series : w.comp;
		const event = pageEvent({ slug, userId, siteAdmin: userId === w.admin, form: name.endsWith(' GET') ? undefined : (form?.(w) ?? {}), params: params?.(w) });
		return actions.get(name)!(event);
	}
	const hold = async (tx: Tx, w: W) => {
		await tx.select().from(schema.competition).where(eq(schema.competition.id, w.comp.id)).for('update');
		await tx.select().from(schema.series).where(eq(schema.series.id, w.series.id)).for('update');
	};
	type Take = (tx: Tx, w: W, userId: string) => Promise<unknown>;
	async function answerOrErrorAfter(take: Take, w: W, name: string, userId = signedIn(w, name)): Promise<unknown> {
		if (ACTIONS[name].closedFirst) await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
		if (ACTIONS[name].stoppedFirst) await db.update(schema.organisation).set({ stoppedAt: new Date() }).where(eq(schema.organisation.id, w.organisation.id));
		const [r] = await inTurn(
			async (tx) => {
				await hold(tx, w);
				await take(tx, w, userId);
			},
			() => act(w, name, userId)
		);
		return r.status === 'fulfilled' ? r.value : r.reason;
	}
	const saved = (w: W) => {
		const { changeLog: c, auditLog: a, competition, asset, series } = schema;
		const people = [w.owner, w.organiser, w.admin];
		return Promise.all([
			db.$count(c, eq(c.competitionId, w.comp.id)),
			db.$count(a, inArray(a.actorUserId, people)),
			db.$count(competition, inArray(competition.createdBy, people)),
			db.$count(asset, eq(asset.seriesId, w.series.id)),
			db.select({ name: competition.name, shown: competition.archivePublic }).from(competition).where(eq(competition.id, w.comp.id)),
			db.select().from(series).where(eq(series.id, w.series.id))
		]);
	};

	const nothing: Take = async () => {};
	const suspendPerson: Take = (tx, _, userId) => suspending(userId)(tx);
	const suspendCompetition: Take = (tx, w) => tx.update(schema.competition).set({ suspendedAt: new Date() }).where(eq(schema.competition.id, w.comp.id));
	const removeRole: Take = async (tx, w, userId) => {
		const { competitionMember: m, seriesMember: s } = schema;
		await tx.delete(m).where(and(eq(m.competitionId, w.comp.id), eq(m.userId, userId)));
		await tx.delete(s).where(and(eq(s.seriesId, w.series.id), eq(s.userId, userId)));
	};
	const revokeSiteAdmin: Take = (tx, w) => tx.delete(schema.siteAdmin).where(eq(schema.siteAdmin.userId, w.admin));

	const NOT_YOURS = { status: 403, body: { message: 'Du har inte behörighet till den här tävlingen' } };
	const NOT_YOUR_SERIES = { status: 403, body: { message: 'Du har inte behörighet till den här serien' } };
	const SUSPENDED = { status: 423, body: { message: 'Tävlingen är tillfälligt avstängd av plattformsadministratören och kan inte ändras.' } };
	const NOT_LOGGED_IN = { status: 403, body: { message: expect.stringContaining('Ditt konto är tillfälligt avstängt') } };
	const NO_SUCH_PAGE = { status: 404, body: { message: expect.stringMatching(/^(Sidan|Organisationen) finns inte$/) } };

	type Case = [what: string, take: Take, refusal: object];
	const casesOf = (name: string): Case[] => {
		if (isPlatforms(name))
			return [
				['somebody who is no longer a site admin', revokeSiteAdmin, NO_SUCH_PAGE],
				['a site admin who is suspended', suspendPerson, NO_SUCH_PAGE]
			];
		if (name === 'admin/new default') return [['somebody who is suspended', suspendPerson, NOT_LOGGED_IN]];
		const refusal = isSeries(name) ? NOT_YOUR_SERIES : NOT_YOURS;
		const ofAPerson: Case[] = [
			['somebody without the role', removeRole, refusal],
			['somebody who is suspended', suspendPerson, refusal]
		];
		return alsoInASuspendedCompetition(name) ? ofAPerson : [...ofAPerson, ['anybody, in a suspended competition', suspendCompetition, SUSPENDED]];
	};

	async function expectSavedAfter(take: Take, name: string) {
		const r = (await answerOrErrorAfter(take, await somethingToChangeForEveryAction(), name)) as { status?: number } | undefined;
		expect(r?.status ?? 200, JSON.stringify(r)).toBeLessThan(400);
	}

	describe.each(Object.keys(ACTIONS))('%s', (name) => {
		it('is saved for those who may', () => expectSavedAfter(nothing, name));

		it.each(casesOf(name))('is refused for %s', async (_, take, refusal) => {
			const w = await somethingToChangeForEveryAction();
			const before = await saved(w);
			expect(await answerOrErrorAfter(take, w, name)).toMatchObject(refusal);
			expect(await saved(w)).toEqual(before);
		});
	});

	it.each(Object.keys(ACTIONS).filter(alsoInASuspendedCompetition))('%s is saved also in a suspended competition', (name) =>
		expectSavedAfter(suspendCompetition, name)
	);

	it('an export of personal data is logged', async () => {
		const w = await somethingToChangeForEveryAction();
		const file = await ((await act(w, EXPORT, w.owner)) as Response).json();
		const logged = await db.select().from(schema.auditLog).where(eq(schema.auditLog.competitionId, w.comp.id));
		expect(logged).toMatchObject([
			{ actorUserId: w.owner, actorKind: 'user', action: 'competition.export_personal_data', seriesId: w.series.id, details: { patrols: file.patrols.length } }
		]);
		expect(file.patrols).toHaveLength(3);
	});

	it('a year is shown or hidden although another year in the series is suspended', async () => {
		const w = await somethingToChangeForEveryAction();
		const other = await newWorld();
		made.comps.push(other.comp.id);
		made.users.push(other.owner, other.organiser, other.other);
		await db.update(schema.competition).set({ seriesId: w.series.id, suspendedAt: new Date() }).where(eq(schema.competition.id, other.comp.id));
		expect(await act(w, SHOW_YEAR, w.owner)).toMatchObject({ ok: true });
		const years = await db.select().from(schema.competition).where(eq(schema.competition.seriesId, w.series.id));
		expect(new Map(years.map((c) => [c.id, c.archivePublic]))).toEqual(
			new Map([
				[w.comp.id, false],
				[other.comp.id, true]
			])
		);
	});

	describe('with temporary access', () => {
		const mine = (w: W) => and(eq(schema.siteAdminAccess.userId, w.admin), eq(schema.siteAdminAccess.competitionId, w.comp.id));
		const end: Take = (tx, w) => tx.update(schema.siteAdminAccess).set({ endedAt: new Date() }).where(mine(w));
		const expire: Take = (tx, w) =>
			tx
				.update(schema.siteAdminAccess)
				.set({ expiresAt: new Date(Date.now() - 1000) })
				.where(mine(w));
		const give = (q: Tx | typeof db, w: W) =>
			q
				.insert(schema.siteAdminAccess)
				.values({ userId: w.admin, competitionId: w.comp.id, role: 'organiser', reason, expiresAt: new Date(Date.now() + 3600_000) });
		const renew: Take = async (tx, w, userId) => {
			await end(tx, w, userId);
			await give(tx, w);
		};
		const moveToSomebodyElse: Take = (tx, w) => tx.update(schema.siteAdminAccess).set({ userId: w.other }).where(mine(w));
		const moveToAnotherCompetition: Take = async (tx, w) => {
			const [c] = await tx
				.insert(schema.competition)
				.values({ slug: `${w.comp.slug}-annan`, name: 'Annan', startDate: '2099-05-15', endDate: '2099-05-15', patrolCodeKey: 'k' })
				.returning();
			made.comps.push(c.id);
			await tx.update(schema.siteAdminAccess).set({ competitionId: c.id }).where(mine(w));
		};
		async function withAccess() {
			const w = await somethingToChangeForEveryAction();
			await give(db, w);
			return w;
		}

		describe.each(['settings basics', 'settings memberAdd', 'messages send'])('%s', (action) => {
			const name = `admin/[slug]/${action}`;

			it('is saved while the access lasts', async () => {
				const w = await withAccess();
				expect(await answerOrErrorAfter(nothing, w, name, w.admin)).not.toHaveProperty('status');
			});

			it('is saved when the access is renewed before its turn', async () => {
				const w = await withAccess();
				expect(await answerOrErrorAfter(renew, w, name, w.admin)).not.toHaveProperty('status');
			});

			it('is saved when it waits for the access to be renewed', async () => {
				const w = await withAccess();
				const [r] = await inTurn(
					(tx) => renew(tx, w, w.admin),
					() => act(w, name, w.admin)
				);
				expect(r).toMatchObject({ status: 'fulfilled', value: expect.not.objectContaining({ status: expect.anything() }) });
			});

			it.each<Case>([
				['when it has ended', end, NOT_YOURS],
				['when only somebody else has one', moveToSomebodyElse, NOT_YOURS],
				['when it is for another competition', moveToAnotherCompetition, NOT_YOURS],
				['when it has expired', expire, NOT_YOURS],
				['for somebody who is no longer a site admin', revokeSiteAdmin, NOT_YOURS],
				['for a site admin who is suspended', suspendPerson, NOT_YOURS],
				['in a suspended competition', suspendCompetition, SUSPENDED]
			])('is refused %s', async (_, take, refusal) => {
				const w = await withAccess();
				const before = await saved(w);
				expect(await answerOrErrorAfter(take, w, name, w.admin)).toMatchObject(refusal);
				expect(await saved(w)).toEqual(before);
			});
		});
	});
});
