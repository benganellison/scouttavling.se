/**
 * Integration test against the dev/CI database: several people who change a competition's setup, look, codes or
 * organisers at the same time, and what can still be done with an archived one. Each change goes through the page
 * or route that makes it. All data is invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';
import { aReason } from './testing/reason.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));
// Each test makes its own competitions, and waits for locks on purpose.
vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(!ok)('organisers at the same time (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { withoutAccount } = await import('./right.ts');
	const { and, asc, eq, inArray, isNotNull, isNull } = await import('drizzle-orm');
	const { randomBytes, randomInt } = await import('node:crypto');
	const { DEFAULT_ITEM } = await import('@scouttavling/domain');
	const { encodePng } = await import('./pngEncode.ts');
	const { anonymiseCompetition } = await import('./anonymise.ts');
	const { latestSeq } = await import('./changes.ts');
	const { activeInvites, decryptSecret } = await import('./invites.ts');
	const { listConflicts } = await import('./reports.ts');
	const { redeemInvite } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { syncCommands } = await import('./field/commands.ts');
	const { generateDeviceKey, signCommand, signLeadRequest, uuidv7 } = await import('#lib/field/protocol.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { holding, inTurn, sharing } = await import('./testing/atOnce.ts');
	const { newWorld, saysArchived } = await import('./testing/writers.ts');
	const overview = await import('../../routes/admin/[slug]/+page.server.ts');
	const removal = await import('../../routes/admin/[slug]/anonymise/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const invites = await import('../../routes/admin/[slug]/invites/+page.server.ts');
	const stations = await import('../../routes/admin/[slug]/stations/+page.server.ts');
	const volunteerCodes = await import('../../routes/admin/[slug]/print/volunteers/+page.server.ts');
	const leadCodes = await import('../../routes/admin/[slug]/print/leads/+page.server.ts');
	const newPatrol = await import('../../routes/admin/[slug]/patrols/new/+page.server.ts');
	const editPatrol = await import('../../routes/admin/[slug]/patrols/[nr]/edit/+page.server.ts');
	const importPage = await import('../../routes/admin/[slug]/import/+page.server.ts');
	const register = await import('../../routes/t/[slug]/anmal/+page.server.ts');
	const next = await import('../../routes/admin/[slug]/next-edition/+page.server.ts');
	const seriesPage = await import('../../routes/admin/series/[slug]/+page.server.ts');
	const siteAdmin = await import('../../routes/site-admin/c/[slug]/+page.server.ts');
	const { POST: leadRoute } = await import('../../routes/api/v1/field/[slug]/lead/+server.ts');

	type World = Awaited<ReturnType<typeof newWorld>>;
	const made = { comps: [] as string[], users: [] as string[], series: [] as string[] };
	afterAll(async () => {
		for (const id of made.series) made.comps.push(...(await db.select().from(schema.competition).where(eq(schema.competition.seriesId, id))).map((c) => c.id));
		if (made.comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, made.comps));
		if (made.series.length) await db.delete(schema.series).where(inArray(schema.series.id, made.series));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
	});
	async function world(): Promise<World> {
		const w = await newWorld();
		made.comps.push(w.comp.id);
		made.users.push(w.owner, w.organiser, w.other);
		return w;
	}

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	type Action = (event: any) => any;
	/* eslint-enable @typescript-eslint/no-explicit-any */
	/** What the page answers: `ok`, the status of a refusal, or the error that was thrown. A redirect is ok. */
	const press = (action: Action, slug: string, userId: string, form: Fields, more: { siteAdmin?: boolean; params?: Record<string, string> } = {}) =>
		Promise.resolve()
			.then(() => action(pageEvent({ slug, userId, form, ...more })))
			.catch((e: unknown) => e)
			.then((r: { status?: number } | undefined) => (r instanceof Error ? r : (r?.status ?? 200) >= 400 ? r : 'ok'));
	const values = (settled: PromiseSettledResult<unknown>[]) => settled.map((s) => (s.status === 'fulfilled' ? s.value : s.reason));
	const compOf = async (id: string) => (await db.select().from(schema.competition).where(eq(schema.competition.id, id)))[0];
	const stationsOf = (id: string) => db.select().from(schema.station).where(eq(schema.station.competitionId, id)).orderBy(asc(schema.station.sort));
	const picture = (red: number) => new File([Buffer.from(encodePng(64, 64, () => [red, 54, 96, 255]))], 'bild.png', { type: 'image/png' });
	async function archive(w: World) {
		await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
		await anonymiseCompetition(withoutAccount(w.comp.id), { kind: 'user', userId: w.owner });
	}
	/** One series with three editions, of which the one with the lowest id is archived. */
	async function series() {
		const editions = [await world(), await world(), await world()].sort((a, b) => (a.comp.id < b.comp.id ? -1 : 1));
		const [s] = await db
			.insert(schema.series)
			.values({ slug: `serie-${randomBytes(5).toString('hex')}`, name: 'Skrivserien' })
			.returning();
		made.series.push(s.id);
		for (const [i, w] of editions.entries())
			await db
				.update(schema.competition)
				.set({ seriesId: s.id, editionYear: 2097 + i })
				.where(eq(schema.competition.id, w.comp.id));
		await archive(editions[0]);
		return { ...s, editions, owner: editions[1].owner };
	}
	const seriesOf = async (id: string) => (await db.select().from(schema.series).where(eq(schema.series.id, id)))[0];

	describe('the look of a series', () => {
		it('can be changed by several at once, together with an edition’s own, and every edition hears of it', async () => {
			const s = await series();
			const before = await Promise.all(s.editions.map((e) => latestSeq(e.comp.id)));
			const change = (action: Action, form: Fields) => () => press(action, s.slug, s.owner, form);
			const changes = [
				change(seriesPage.actions.appearance, { accentColor: '#112233', coverFit: 'cover' }),
				change(seriesPage.actions.classColors, { class: 'Spårare', color_Spårare: '#445566' }),
				...[1, 2, 3].map((red) => change(seriesPage.actions.upload, { kind: 'cover', file: picture(red) })),
				() => press(settings.actions.appearance, s.editions[2].comp.slug, s.editions[2].owner, { accentColor: '#778899' }),
				change(seriesPage.actions.removeImage, { kind: 'event_logo' })
			];
			// All of them wait for the last edition, having got as far as they can.
			expect(values(await inTurn(holding(s.editions[2].comp.id), ...changes))).toEqual(changes.map(() => 'ok'));
			expect(await seriesOf(s.id)).toMatchObject({ accentColor: '#112233', coverFit: 'cover', classColors: { Spårare: '#445566' } });
			expect(await db.select({ kind: schema.asset.kind }).from(schema.asset).where(eq(schema.asset.seriesId, s.id))).toEqual([{ kind: 'cover' }]);
			for (const [i, e] of s.editions.entries()) expect(await latestSeq(e.comp.id)).toBeGreaterThanOrEqual(before[i] + 6);

			expect(values(await Promise.all([...changes, ...changes].map((run) => run().then((value) => ({ status: 'fulfilled' as const, value })))))).toEqual(
				[...changes, ...changes].map(() => 'ok')
			);
		});
	});

	describe('next year’s edition', () => {
		const form = (slug: string): Fields => ({ name: 'Skrivserien 2100', slug, date_0: '2100-05-15' });

		it('can be made from an archived one, also from one without a series, which then gets one', async () => {
			const s = await series();
			const [old] = s.editions;
			await db.update(schema.competition).set({ editionYear: 2100 }).where(eq(schema.competition.id, old.comp.id));
			expect(await press(next.actions.default, old.comp.slug, old.owner, form(`${s.slug}-ny`))).toBe('ok');
			const [created] = await db
				.select()
				.from(schema.competition)
				.where(eq(schema.competition.slug, `${s.slug}-ny`));
			expect(created).toMatchObject({ seriesId: s.id, status: 'draft', anonymisedAt: null });
			expect(await stationsOf(created.id)).toHaveLength(2);
			expect(await latestSeq(created.id)).toBe(1);

			const alone = await world();
			await archive(alone);
			expect(await press(next.actions.default, alone.comp.slug, alone.owner, form(`${alone.comp.slug}-ny`))).toBe('ok');
			const { seriesId, anonymisedAt } = await compOf(alone.comp.id);
			made.series.push(seriesId!);
			expect(anonymisedAt).not.toBeNull();
		});

		it('is made once when two ask for it', async () => {
			const w = await world();
			const ask = () => press(next.actions.default, w.comp.slug, w.owner, form(`${w.comp.slug}-ny`));
			const answers = values(await inTurn(holding(w.comp.id), ask, ask));
			const { seriesId } = await compOf(w.comp.id);
			made.series.push(seriesId!);
			expect(answers).toEqual(['ok', expect.objectContaining({ status: 409 })]);
			expect(await db.$count(schema.competition, eq(schema.competition.seriesId, seriesId!))).toBe(2);
		});
	});

	describe('changes that need the competition for themselves', () => {
		it('wait for each other: two owners, and a site admin who suspends the competition', async () => {
			const w = await world();
			const otherNo = String(randomInt(1e11, 1e12));
			await db.update(schema.appUser).set({ memberNo: otherNo }).where(eq(schema.appUser.id, w.other));
			await db.insert(schema.siteAdmin).values({ userId: w.other, grantedBy: 'cli:test', reason: 'Bara ett test' });
			await db.update(schema.competitionMember).set({ role: 'owner' }).where(eq(schema.competitionMember.userId, w.organiser));
			const answers = await inTurn(
				holding(w.comp.id),
				() => press(settings.actions.memberAdd, w.comp.slug, w.owner, { memberNo: otherNo, role: 'organiser' }),
				() => press(settings.actions.memberRemove, w.comp.slug, w.organiser, { userId: w.owner }),
				() => press(settings.actions.memberLeave, w.comp.slug, w.organiser, {}),
				() => press(siteAdmin.actions.suspend, w.comp.slug, w.other, { suspend: '1', reason: 'Utreds efter ett ärende' }, { siteAdmin: true })
			);
			// The last owner can't leave.
			expect(values(answers)).toEqual(['ok', 'ok', expect.objectContaining({ status: 400 }), 'ok']);
			const members = await db.select().from(schema.competitionMember).where(eq(schema.competitionMember.competitionId, w.comp.id));
			expect(members.map((m) => [m.userId, m.role]).sort()).toEqual(
				[
					[w.organiser, 'owner'],
					[w.other, 'organiser']
				].sort()
			);
			expect((await compOf(w.comp.id)).suspendedAt).not.toBeNull();
		});

		it('the removal is refused for a competition that is live again', async () => {
			const w = await world();
			await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
			const answers = await inTurn(
				holding(w.comp.id),
				() => press(overview.actions.status, w.comp.slug, w.owner, { to: 'live' }),
				() => press(removal.actions.default, w.comp.slug, w.owner, { confirm: w.comp.name })
			);
			expect(values(answers)).toEqual(['ok', expect.objectContaining({ status: 409, data: { error: 'Avsluta tävlingen först.' } })]);
			expect(await compOf(w.comp.id)).toMatchObject({ status: 'live', anonymisedAt: null });
		});
	});

	describe('an archived competition', () => {
		it('keeps its status', async () => {
			const w = await world();
			await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
			for (const to of ['live', 'draft', 'closed']) {
				const beforeForm = () => archive(w);
				const event = pageEvent({ slug: w.comp.slug, userId: w.owner, form: { to }, ...(to === 'live' ? { beforeForm } : {}) });
				const answer = await Promise.resolve(overview.actions.status(event)).catch((e: unknown) => e);
				expect(answer).toSatisfy(saysArchived);
				expect(await compOf(w.comp.id)).toMatchObject({ status: 'closed', anonymisedAt: expect.any(Date) });
			}
		});

		it('can get another owner from a site admin, with a reason, but not in the organisers’ pages', async () => {
			const w = await world();
			const otherNo = String(randomInt(1e11, 1e12));
			await db.update(schema.appUser).set({ memberNo: otherNo }).where(eq(schema.appUser.id, w.other));
			await db.insert(schema.siteAdmin).values({ userId: w.organiser, grantedBy: 'test', reason: 'Testar en arkiverad tävling' });
			await db.insert(schema.siteAdminAccess).values({
				userId: w.organiser,
				competitionId: w.comp.id,
				role: 'organiser',
				reason: aReason('Hjälper till på distans'),
				expiresAt: new Date(Date.now() + 3600_000)
			});
			const members = async () =>
				(await db.select().from(schema.competitionMember).where(eq(schema.competitionMember.competitionId, w.comp.id))).map((m) => [m.userId, m.role]);
			await db
				.delete(schema.competitionMember)
				.where(and(eq(schema.competitionMember.competitionId, w.comp.id), eq(schema.competitionMember.userId, w.organiser)));

			// With temporary access, a site admin is like an organiser.
			const adding = pageEvent({
				slug: w.comp.slug,
				userId: w.organiser,
				siteAdmin: true,
				form: { memberNo: otherNo, role: 'organiser' },
				beforeForm: () => archive(w)
			});
			expect(await settings.actions.memberAdd(adding)).toMatchObject({ status: 409, data: { section: 'members', memberNo: otherNo } });
			expect(await members()).toEqual([[w.owner, 'owner']]);

			const replace = (reason: string) =>
				press(siteAdmin.actions.ownerReplace, w.comp.slug, w.organiser, { memberNo: otherNo, userId: w.owner, reason }, { siteAdmin: true });
			expect(await replace('kort')).toMatchObject({ status: 400 });
			expect(await replace('Ägaren har slutat, ärende från distriktet')).toBe('ok');
			expect(await members()).toEqual([[w.other, 'owner']]);
			const [log] = await db
				.select()
				.from(schema.auditLog)
				.where(and(eq(schema.auditLog.competitionId, w.comp.id), eq(schema.auditLog.action, 'owner.replace')));
			expect(log).toMatchObject({ actorKind: 'site_admin', reason: 'Ägaren har slutat, ärende från distriktet' });
		});

		it('a refused form gets the reason in the shape its page shows, with what was typed', async () => {
			const w = await world();
			const messages = await import('../../routes/admin/[slug]/messages/+page.server.ts');
			const event = pageEvent({
				slug: w.comp.slug,
				userId: w.owner,
				form: { title: 'Regn', body: 'Ta på regnkläder', audience: 'all' },
				beforeForm: () => archive(w)
			});
			expect(await messages.actions.send(event)).toMatchObject({
				status: 409,
				data: { title: 'Regn', body: 'Ta på regnkläder', message: expect.stringContaining('arkiverad') }
			});

			const other = await world();
			const code = pageEvent({ slug: other.comp.slug, userId: other.owner, form: { target: other.stations[0] }, beforeForm: () => archive(other) });
			expect(await invites.actions.rotate(code)).toMatchObject({ status: 409, data: { message: expect.stringContaining('arkiverad') } });
		});
	});

	describe('the setup', () => {
		const item = { ...DEFAULT_ITEM, id: null, name: 'Moment', distinctValues: [], countMultiplier: 1, styleEnabled: false, styleMin: 0, styleMax: 0 };
		const payload = (w: World, station: number, more: object = {}): Fields => ({
			payload: JSON.stringify({
				id: w.stations[station],
				name: ['Knopar', 'Eld'][station],
				customCode: '',
				dayId: null,
				allTracks: true,
				trackIds: [],
				startable: true,
				items: [{ ...item, id: w.items[station] }],
				...more
			})
		});

		it('stations created, moved and deleted at the same time all go through, and the order has no gaps', async () => {
			const w = await world();
			const create = () => press(stations.actions.create, w.comp.slug, w.owner, {});
			const answers = await inTurn(
				holding(w.comp.id),
				create,
				create,
				() => press(stations.actions.move, w.comp.slug, w.organiser, { id: w.stations[0], dir: 'down' }),
				() => press(stations.actions.delete, w.comp.slug, w.owner, { id: w.stations[0] }),
				create,
				() => press(stations.actions.move, w.comp.slug, w.organiser, { id: w.stations[1], dir: 'down' })
			);
			expect(values(answers)).toEqual(answers.map(() => 'ok'));
			const rows = await stationsOf(w.comp.id);
			expect(rows.map((s) => s.sort)).toEqual([1, 2, 3, 4]);
			expect(rows[1].id).toBe(w.stations[1]);
		});

		it('two stations can’t get the same code', async () => {
			const w = await world();
			const save = (station: number) => () => press(stations.actions.save, w.comp.slug, w.owner, payload(w, station, { customCode: 'X9' }));
			expect(values(await inTurn(holding(w.comp.id), save(0), save(1)))).toEqual([
				'ok',
				expect.objectContaining({ status: 400, data: expect.objectContaining({ errors: { customCode: expect.stringContaining('X9') } }) })
			]);
			expect((await stationsOf(w.comp.id)).map((s) => s.customCode)).toEqual(['X9', null]);
		});

		it('two patrols that get each other’s numbers at once are both told that the number is used', async () => {
			const w = await world();
			const numbers = async () => (await db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, w.comp.id))).map((p) => p.number).sort();
			const swap = (from: number, to: number) => () =>
				press(
					editPatrol.actions.save,
					w.comp.slug,
					w.owner,
					{ name: 'Byter', number: String(to), status: 'registered', statusWas: 'registered' },
					{ params: { nr: String(from) } }
				);
			const used = (n: number) => expect.objectContaining({ status: 400, data: expect.objectContaining({ errors: { number: `Nummer ${n} används redan` } }) });
			expect(values(await inTurn(holding(w.comp.id), swap(101, 102), swap(102, 101)))).toEqual([used(102), used(101)]);
			// One at a time: an edit waits for whoever else changes patrols' numbers or creates patrols.
			const [moved, seen] = await inTurn(
				(tx) => tx.select().from(schema.competition).where(eq(schema.competition.id, w.comp.id)).for('no key update'),
				swap(101, 150),
				numbers
			);
			expect(values([moved, seen])).toEqual(['ok', [101, 102]]);
			expect(await numbers()).toEqual([102, 150]);
		});

		it('two days added at once become two dates, and a day that gets a station is kept', async () => {
			const w = await world();
			await db.update(schema.competition).set({ multiDay: true, endDate: '2099-05-17' }).where(eq(schema.competition.id, w.comp.id));
			const days = await db
				.insert(schema.day)
				.values(['F', 'L', 'S'].map((prefix, i) => ({ competitionId: w.comp.id, date: `2099-05-${15 + i}`, name: `Dag ${i + 1}`, prefix, sort: i + 1 })))
				.returning();
			await db.update(schema.station).set({ dayId: days[0].id }).where(eq(schema.station.competitionId, w.comp.id));
			const add = () => press(settings.actions.addDay, w.comp.slug, w.owner, {});
			const answers = await inTurn(
				holding(w.comp.id),
				add,
				add,
				() => press(stations.actions.create, w.comp.slug, w.organiser, { dayId: days[2].id }),
				() => press(settings.actions.removeDay, w.comp.slug, w.owner, { id: days[2].id }),
				() => press(settings.actions.removeDay, w.comp.slug, w.owner, { id: days[1].id })
			);
			expect(values(answers)).toEqual(['ok', 'ok', 'ok', expect.objectContaining({ status: 400 }), 'ok']);
			const left = await db.select().from(schema.day).where(eq(schema.day.competitionId, w.comp.id)).orderBy(asc(schema.day.sort));
			expect(left.map((d) => [d.sort, d.date])).toEqual([
				[1, '2099-05-15'],
				[2, '2099-05-17'],
				[3, '2099-05-18'],
				[4, '2099-05-19']
			]);
			expect(await compOf(w.comp.id)).toMatchObject({ startDate: '2099-05-15', endDate: '2099-05-19' });
		});

		it('the same class added twice is there once', async () => {
			const w = await world();
			const add = () => press(settings.actions.tracks, w.comp.slug, w.owner, { newTrack: 'Rover' });
			expect(values(await inTurn(holding(w.comp.id), add, add))).toEqual(['ok', expect.objectContaining({ status: 400 })]);
			const rover = and(eq(schema.track.competitionId, w.comp.id), eq(schema.track.name, 'Rover'));
			expect(await db.$count(schema.track, rover)).toBe(1);
		});

		describe('a class deleted while a patrol gets it', () => {
			const contact = { contactName: 'Kim Påhittad', contactPhone: '070-123 45 67', contactEmail: 'kim@example.org' };
			const patrolForm = (trackId: string, number: number): Fields => ({
				...contact,
				name: 'Ny klass',
				number: String(number),
				trackId,
				status: 'registered',
				statusWas: 'registered'
			});
			const gone = { status: 400, data: { errors: { trackId: 'Välj en annan klass: den här finns inte längre.' } } };
			/** Each way to give a patrol the class, as its page does it. `without`: the answer when there is no such class. */
			const ways: Record<string, { run: (w: World, trackId: string) => Promise<unknown>; without: 'ok' | object }> = {
				'the form of a new patrol': { run: (w, id) => press(newPatrol.actions.save, w.comp.slug, w.owner, patrolForm(id, 200)), without: gone },
				'the patrol form': {
					run: (w, id) => press(editPatrol.actions.save, w.comp.slug, w.owner, patrolForm(id, 101), { params: { nr: '101' } }),
					without: gone
				},
				registration: {
					run: (w, id) =>
						press(register.actions.default, w.comp.slug, w.other, {
							...contact,
							patrolName: 'Ny klass',
							troop: 'Påhittade kåren',
							trackId: id,
							firstName: ['Alva', 'Bo'],
							lastName: ['Påhittad', 'Påhittad'],
							leader: '0',
							consent: 'on'
						}),
					without: gone
				},
				// A class that the file names and the competition doesn't have is left out.
				import: {
					run: (w) =>
						press(importPage.actions.commit, w.comp.slug, w.owner, {
							payload: JSON.stringify({
								rows: [{ patrolName: 'Ny klass', troop: '', trackText: 'Rover', action: 'create', paid: null, patrolId: null }],
								createTracks: []
							})
						}),
					without: 'ok'
				}
			};
			it.each(Object.keys(ways).flatMap((way) => ['the class', 'the patrol'].map((first) => [way, first])))('%s, with %s first', async (way, first) => {
				const w = await world();
				const [{ id }] = await db.insert(schema.track).values({ competitionId: w.comp.id, name: 'Rover', sort: 2 }).returning();
				const save = () => ways[way].run(w, id);
				const remove = () => press(settings.actions.removeTrack, w.comp.slug, w.owner, { id });
				const answers = values(await inTurn(holding(w.comp.id), ...(first === 'the class' ? [remove, save] : [save, remove])));
				const has = await db.$count(schema.patrol, eq(schema.patrol.trackId, id));
				const exists = await db.$count(schema.track, eq(schema.track.id, id));
				if (first === 'the class') {
					expect(answers).toMatchObject(['ok', ways[way].without]);
					expect([has, exists]).toEqual([0, 0]);
				} else {
					expect(answers).toEqual(['ok', expect.objectContaining({ status: 400, data: expect.objectContaining({ section: 'tracks' }) })]);
					expect([has, exists]).toEqual([1, 1]);
				}
			});
		});

		it('codes: every way to make one at once leaves one that works for each', async () => {
			const w = await world();
			const rotate = (form: Fields) => () => press(invites.actions.rotate, w.comp.slug, w.owner, form);
			const runs = [
				rotate({ target: w.stations[1] }),
				() => press(volunteerCodes.actions.createMissing, w.comp.slug, w.organiser, {}),
				() => press(volunteerCodes.actions.createMissing, w.comp.slug, w.owner, {}),
				rotate({ target: w.stations[0] }),
				rotate({ target: 'startfinish' }),
				rotate({ target: 'startfinish' }),
				rotate({ target: w.stations[0], lead: '1' }),
				() => press(leadCodes.actions.createMissing, w.comp.slug, w.organiser, {})
			];
			expect(values(await inTurn(holding(w.comp.id), ...runs))).toEqual(runs.map(() => 'ok'));
			const rows = await db.select().from(schema.invite).where(eq(schema.invite.competitionId, w.comp.id));
			// Station 1: one for the volunteers' pages and a new one. Station 2: one, which the pages keep. The desk: two. The leads: one each.
			expect(rows).toHaveLength(7);
			const working = rows.filter((i) => !i.revokedAt).map((i) => `${i.stationId} ${i.lead}`);
			expect(working.sort()).toEqual([...w.stations.flatMap((id) => [`${id} false`, `${id} true`]), 'null false'].sort());
			for (const lead of [false, true])
				for (const i of (await activeInvites(w.comp.id, { lead })).values()) expect(await decryptSecret(w.comp.patrolCodeKey, i.secretEnc)).toBeTruthy();
		});

		it('codes for the stations that have none, asked for twice at once: one each, and the first one made works', async () => {
			const w = await world();
			const stored = () =>
				db
					.select()
					.from(schema.invite)
					.where(and(eq(schema.invite.competitionId, w.comp.id), eq(schema.invite.lead, false), isNotNull(schema.invite.stationId)));
			await db.delete(schema.invite).where(eq(schema.invite.competitionId, w.comp.id));
			let first: Awaited<ReturnType<typeof stored>> = [];
			const create = (userId: string) => press(volunteerCodes.actions.createMissing, w.comp.slug, userId, {});
			const both = await inTurn(
				holding(w.comp.id),
				async () => {
					const r = await create(w.owner);
					first = await stored();
					return r;
				},
				() => create(w.organiser)
			);
			expect(values(both)).toEqual(['ok', 'ok']);
			const sorted = (rows: typeof first) => rows.toSorted((a, b) => (a.id < b.id ? -1 : 1));
			expect(first.map((i) => i.stationId).toSorted()).toEqual(w.stations.toSorted());
			expect(sorted(await stored())).toEqual(sorted(first));
			for (const i of first) {
				const secret = (await decryptSecret(w.comp.patrolCodeKey, i.secretEnc))!;
				const { deviceId } = await redeemInvite({ secret, displayName: 'Påhittad', publicJwk: (await generateDeviceKey()).publicJwk });
				expect(deviceId).toBeTruthy();
			}
		});

		describe('while phones report', () => {
			async function join(w: World, station: number, displayName: string, lead = false) {
				const target = { target: w.stations[station], ...(lead ? { lead: '1' } : {}) };
				if (!(await activeInvites(w.comp.id, { lead })).has(w.stations[station])) await press(invites.actions.rotate, w.comp.slug, w.owner, target);
				const secret = (await decryptSecret(w.comp.patrolCodeKey, (await activeInvites(w.comp.id, { lead })).get(w.stations[station])!.secretEnc))!;
				const key = await generateDeviceKey();
				const { deviceId, grant } = await redeemInvite({ secret, displayName, publicJwk: key.publicJwk });
				const headers = { authorization: `Grant ${grant}` };
				const ctx = () => authenticateDevice(new Request(`http://localhost/api/v1/field/${w.comp.slug}/sync`, { headers }), w.comp.slug);
				let seq = 0;
				// It has been in contact, so that what the tests run at the same time is only the report or the decision.
				await syncCommands(await ctx(), []);
				return {
					deviceId,
					ctx,
					async report(value: number, patrol = 0) {
						const command = await signCommand(key.privateKey, {
							commandId: uuidv7(),
							deviceId,
							deviceSeq: ++seq,
							clientNow: new Date().toISOString(),
							baseVersion: null,
							prev: null,
							type: 'SetScore',
							payload: { patrolId: w.patrols[patrol].id, itemId: w.items[station], value, style: null }
						});
						const from = await ctx();
						return async () => (await syncCommands(from, [command])).results[0].result;
					},
					async decide(deviceOfChoice: string) {
						const [c] = await listConflicts(w.comp.id);
						const request = await signLeadRequest(key.privateKey, {
							requestId: uuidv7(),
							deviceId,
							competitionId: w.comp.id,
							clientNow: new Date().toISOString(),
							type: 'Decide',
							conflictId: c.id,
							seen: c.seen,
							choice: { use: 'report', deviceId: deviceOfChoice }
						} as never);
						return async () => {
							const post = new Request(`http://localhost/api/v1/field/${w.comp.slug}/lead`, { method: 'POST', headers, body: JSON.stringify({ request }) });
							return (await leadRoute({ request: post, params: { slug: w.comp.slug } } as never)).status;
						};
					}
				};
			}
			const scores = (w: World) => db.$count(schema.score, eq(schema.score.competitionId, w.comp.id));

			it('a station with a report is kept, whichever of the two came first', async () => {
				for (const first of ['the report', 'the deletion']) {
					const w = await world();
					const phone = await join(w, 0, 'Anna');
					const report = await phone.report(7);
					const remove = () => press(stations.actions.delete, w.comp.slug, w.owner, { id: w.stations[0] });
					const answers = await inTurn(holding(w.comp.id), ...(first === 'the report' ? [report, remove] : [remove, report]));
					if (first === 'the report') {
						expect(values(answers)).toEqual(['accepted', expect.objectContaining({ status: 400 })]);
						expect([await scores(w), (await stationsOf(w.comp.id)).length]).toEqual([1, 2]);
					} else {
						// The phone goes with its station: its next request says so.
						expect(values(answers)[0]).toBe('ok');
						expect([await scores(w), (await stationsOf(w.comp.id)).length]).toEqual([0, 1]);
						await expect(phone.ctx()).rejects.toMatchObject({ status: 401 });
					}
				}
			});

			it('a score item with a report is kept, and a report about one that is gone is refused', async () => {
				for (const first of ['the report', 'the change']) {
					const w = await world();
					const report = await (await join(w, 0, 'Anna')).report(7);
					const change = () => press(stations.actions.save, w.comp.slug, w.owner, payload(w, 0, { items: [item] }));
					const answers = first === 'the report' ? [await report(), await change()] : [await change(), await report()];
					expect(answers).toEqual(first === 'the report' ? ['accepted', expect.objectContaining({ status: 400 })] : ['ok', 'rejected']);
					expect(await scores(w)).toBe(first === 'the report' ? 1 : 0);
				}
			});

			it('a station is saved without waiting for them, when its items stay and count as before', async () => {
				const w = await world();
				const wider = { ...item, id: w.items[0], name: 'Råbandsknop', max: 25 };
				const save = () => press(stations.actions.save, w.comp.slug, w.owner, payload(w, 0, { name: 'Knopar 2', items: [wider, item] }));
				const itemsNow = async () => {
					const rows = await db.select().from(schema.scoreItem).where(eq(schema.scoreItem.stationId, w.stations[0])).orderBy(asc(schema.scoreItem.sort));
					return rows.map((i) => [i.name, i.max]);
				};
				// What a phone holds while it saves a report: the competition, the station and the item, as foreign keys do.
				const phone = async (tx: Parameters<ReturnType<typeof sharing>>[0]) => {
					await sharing(w.comp.id)(tx);
					await tx.select().from(schema.station).where(eq(schema.station.id, w.stations[0])).for('key share');
					await tx.select().from(schema.scoreItem).where(eq(schema.scoreItem.id, w.items[0])).for('key share');
				};
				expect(values(await inTurn(phone, save, itemsNow))).toEqual([
					'ok',
					[
						['Råbandsknop', 25],
						['Moment', item.max]
					]
				]);
			});

			it.each([
				['goes', []],
				['counts in another way', [{ max: 10 }]]
			])('a station where an item %s is saved when they are done, and refused if the item then has a score', async (_, change) => {
				for (const reported of [false, true]) {
					const w = await world();
					const report = await (await join(w, 0, 'Anna')).report(7);
					const items = [...change.map((c) => ({ ...item, id: w.items[0], ...c })), item];
					const save = () => press(stations.actions.save, w.comp.slug, w.owner, payload(w, 0, { name: 'Knopar 2', items }));
					const nameNow = async () => (await stationsOf(w.comp.id))[0].name;
					const answers = await inTurn(sharing(w.comp.id), save, nameNow, ...(reported ? [report] : []));
					expect(values(answers)).toEqual(reported ? [expect.objectContaining({ status: 400 }), 'Knopar', 'accepted'] : ['ok', 'Knopar']);
					expect([await nameNow(), await scores(w)]).toEqual(reported ? ['Knopar', 1] : ['Knopar 2', 0]);
				}
			});

			it('all stations can be changed while many report', async () => {
				const w = await world();
				const phones = [await join(w, 0, 'Anna'), await join(w, 1, 'Erik')];
				const reports = await Promise.all(phones.flatMap((p) => [0, 1].map((patrol) => p.report(5 + patrol, patrol))));
				const changes = [
					() => press(stations.actions.save, w.comp.slug, w.owner, payload(w, 0, { name: 'Knopar 2' })),
					() => press(stations.actions.move, w.comp.slug, w.owner, { id: w.stations[0], dir: 'down' }),
					() => press(stations.actions.create, w.comp.slug, w.organiser, {}),
					() => press(settings.actions.tracks, w.comp.slug, w.organiser, { newTrack: 'Rover' })
				];
				const done = await Promise.all([...reports, ...changes].map((run) => run()));
				expect(done).toEqual([...reports.map(() => 'accepted'), ...changes.map(() => 'ok')]);
				expect(await scores(w)).toBe(4);
			});

			it('new codes are made while a lead decides, and the decision either counts or is refused', async () => {
				for (const first of ['the decision', 'the codes']) {
					const w = await world();
					const [anna, erik] = [await join(w, 0, 'Anna'), await join(w, 0, 'Erik')];
					const lea = await join(w, 0, 'Lea', true);
					for (const [phone, value] of [[anna, 7] as const, [erik, 9] as const]) await (await phone.report(value))();
					const decide = await lea.decide(erik.deviceId);
					const codes = [
						() => press(invites.actions.rotate, w.comp.slug, w.owner, { target: w.stations[0], lead: '1' }),
						() => press(leadCodes.actions.createMissing, w.comp.slug, w.organiser, {}),
						() => press(invites.actions.rotate, w.comp.slug, w.owner, { target: w.stations[0] })
					];
					const answers = values(await inTurn(holding(w.comp.id), ...(first === 'the decision' ? [decide, ...codes] : [...codes, decide])));
					const decision = answers.splice(first === 'the decision' ? 0 : 3, 1)[0];
					expect(answers).toEqual(['ok', 'ok', 'ok']);
					// 403: the code was replaced first, so the phone is no lead any more.
					expect(decision).toBeOneOf([200, 401, 403]);
					expect(await listConflicts(w.comp.id)).toHaveLength(decision === 200 ? 0 : 1);
					expect(
						await lea.ctx().then(
							(c) => c.superseded,
							() => true
						)
					).toBe(true);
					expect(await db.$count(schema.invite, and(eq(schema.invite.competitionId, w.comp.id), isNull(schema.invite.revokedAt)))).toBe(3);
				}
			});
		});
	});
});
