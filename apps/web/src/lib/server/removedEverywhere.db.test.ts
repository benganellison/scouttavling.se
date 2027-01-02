/**
 * Integration test against the dev/CI database: a removed patrol and a removed member are in no page,
 * printout, export of results or phone. Every place that shows patrols is read three times:
 *
 * 1. before they exist, 2. while they are present, 3. after they are removed.
 *
 * 1 and 3 must be equal, 2 must differ (or the place shows nothing about them, and proves nothing), and
 * after a restore it must be as in 2. So a count that includes a removed patrol fails too, not only a name.
 *
 * A NEW PLACE: add it to `places` below. A page that is nowhere here fails the test “every page is listed”, unless it is excused there. One that must show removed ones (such as the export of personal
 * data) goes in `includes`, one whose address belongs to the removed patrol in `links`, and an answer to a
 * phone in `replies`. All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

/** In the name of everything that is removed. */
const MARKER = 'Zebraspöket';
/** What differs between two readings of the same thing. */
const VOLATILE = new Set([
	'seq',
	'cursor',
	'serverTime',
	'exported',
	'nextCheck',
	'nextCheckAt',
	'updated',
	'lastSeenAt',
	'takenAt',
	'nextNumber',
	'lastActivity',
	'printedAt'
]);

type Read = () => Promise<unknown>;

describe.skipIf(!ok)('a removed patrol and a removed member (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { createPatrol, removePatrol, removedIn, restoreMember, restorePatrol, updatePatrol } = await import('./patrols.ts');
	const { registerPatrol } = await import('./registration.ts');
	const { listConflicts } = await import('./reports.ts');
	const { parkReport, submitReport } = await import('./testing/reports.ts');
	const { redeemInvite } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { buildSnapshot } = await import('./field/snapshot.ts');
	const { syncCommands } = await import('./field/commands.ts');
	const { leadRequest } = await import('./field/lead.ts');
	const { generateDeviceKey, signCommand, signLeadRequest, uuidv7 } = await import('#lib/field/protocol.ts');
	const { sha256 } = await import('./auth.ts');
	const { patrolCodeUrl } = await import('@scouttavling/domain');
	const { eq } = await import('drizzle-orm');
	const { routeModules } = await import('./testing/routeFiles.ts');
	const { randomBytes } = await import('node:crypto');

	const run = randomBytes(4).toString('hex');
	const slug = `removed-${run}`;
	let user: string, hq: string, seriesId: string, comp: typeof schema.competition.$inferSelect;
	let trackId: string, stationId: string, itemId: string, spareTrack: string;
	let stays: Extract<Awaited<ReturnType<typeof registerPatrol>>, { ok: true }>;
	let leaves: typeof stays;
	const grants: Record<'station' | 'lead' | 'desk', { grant: string; deviceId: string; privateKey: CryptoKey }> = {} as never;

	/** What SvelteKit gives a load function or an endpoint, as far as these use it. */
	function event(path: string, params: Record<string, string> = {}, as?: string) {
		const url = new URL(`http://localhost${path}`);
		return {
			url,
			params: { slug, ...params },
			request: new Request(url),
			locals: { user: { id: as ?? user, name: 'Ägare Påhittad', siteAdmin: !as, groups: [], memberNo: `t-re-${run}` } },
			depends: () => {},
			setHeaders: () => {},
			getClientAddress: () => '127.0.0.1',
			cookies: { get: () => undefined },
			parent: async () => ({})
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- one stand-in for every route's own event type
		} as any;
	}
	const admin = `../../routes/admin/[slug]`;
	/** The folders of the pages that this file reads. */
	const folders = new Set<string>();
	/** A page's load by its folder under src/routes. */
	const page = (folder: string, query = '', params: Record<string, string> = {}, as?: () => string): Read => {
		folders.add(folder);
		return async () => {
			const { load } = await PAGES.get(folder)!();
			return load(event(`/${folder}${query}`, params, as?.()));
		};
	};
	/** Those who may import are asked about removed patrols; everything else on the page is like other places. */
	const importPage = async () => (await page('admin/[slug]/import')()) as { removed: unknown[] };
	const PAGES = routeModules<{ load: (e: unknown) => unknown }>('+page.server.ts');
	const form101 = page('admin/[slug]/patrols/[nr]/edit', '', { nr: '101' });
	const phone = (who: keyof typeof grants) =>
		authenticateDevice(new Request('http://localhost/', { headers: { authorization: `Grant ${grants[who].grant}` } }), slug);
	/** Sorted: these lists come in any order, which nobody who reads them goes by. */
	const sorted = <T>(rows: T[]) => rows.toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
	const pack =
		(who: keyof typeof grants): Read =>
		async () => {
			const answer = await buildSnapshot(await phone(who), null);
			return answer.unchanged ? answer : { ...answer, scores: sorted(answer.scores) };
		};
	const importReview = (as?: () => string): Read => {
		const load = page('admin/[slug]/import', '', {}, as);
		return async () => {
			const shows = (await load()) as { existing: { members: unknown[] }[] };
			return { ...shows, existing: shows.existing.map((p) => ({ ...p, members: sorted(p.members) })) };
		};
	};
	/** What the server answers a phone that sends a command. */
	const command =
		(who: keyof typeof grants, deviceSeq: number, what: () => object): Read =>
		async () => {
			const { deviceId, privateKey } = grants[who];
			const body = { commandId: uuidv7(), deviceId, deviceSeq, baseVersion: null, clientNow: new Date().toISOString(), prev: null, ...what() };
			return (await syncCommands(await phone(who), [await signCommand(privateKey, body as never)])).results[0];
		};
	const deed =
		(what: () => object): Read =>
		async () => {
			const { deviceId, privateKey } = grants.lead;
			const body = { requestId: uuidv7(), deviceId, competitionId: comp.id, clientNow: new Date().toISOString(), ...what() };
			return leadRequest(await phone('lead'), await signLeadRequest(privateKey, body as never));
		};

	/** Shows present patrols, members, scores or conflicts, or counts them. */
	const places: Record<string, Read> = {
		'my competitions': page('admin'),
		overview: page('admin/[slug]'),
		'patrol list': page('admin/[slug]/patrols'),
		// Its list of removed members is meant to have them: see `includes`.
		'form of the patrol whose member is removed': async () => ({ ...((await form101()) as object), removedMembers: [] }),
		'HQ’s page of that patrol': page('admin/[slug]/patrol/[nr]', '', { nr: '101' }),
		'its manage page': () => page('m/[token]', '', { token: stays.manageToken })(),
		'follow page of another patrol': () => page('folj/[token]', '', { token: stays.followToken })(),
		'start distribution': page('admin/[slug]/distribution'),
		'import review, apart from the question about removed patrols': async () => ({ ...((await importReview()()) as object), removed: null }),
		'import review for the hq role': importReview(() => hq),
		'HQ’s dashboard': page('admin/[slug]/live'),
		conflicts: page('admin/[slug]/conflicts'),
		'live results for organisers': page('admin/[slug]/results'),
		'results as CSV': async () => (await (await import(`${admin}/results.csv/+server.ts`)).GET(event('/'))).text(),
		statistics: page('admin/[slug]/stats'),
		classes: page('admin/[slug]/settings'),
		'station editor': page('admin/[slug]/stations'),
		'what there is to print': page('admin/[slug]/print'),
		'paper protocols': page('admin/[slug]/print/protocol'),
		'score cards': page('admin/[slug]/print/scorecards'),
		'start lists': page('admin/[slug]/print/startlists'),
		'series for organisers': () => page('admin/series/[slug]', '', { slug: `serie-${run}` })(),
		'public results': page('r/[slug]'),
		'public statistics': page('r/[slug]/statistik'),
		'prize ceremony': () => page('r/[slug]/ceremony', `?class=${trackId}`)(),
		'competition page': page('t/[slug]'),
		'registration form': page('t/[slug]/anmal'),
		'series page': () => page('t/[slug]', '', { slug: `serie-${run}` })(),
		'search for site admins': page('site-admin', `?q=${slug}`),
		'the competition for site admins, apart from what is left of personal data': async () => ({
			...((await page('site-admin/c/[slug]')()) as object),
			personalDataLeft: null
		}),
		'the series for site admins': () => page('site-admin/s/[slug]', '', { slug: `serie-${run}` })(),
		'a station’s phone': pack('station'),
		'a station lead’s phone': pack('lead'),
		'the start & finish desk': pack('desk')
	};
	/** Must have the removed ones too. */
	const includes: Record<string, Read> = {
		'the import review’s question about removed patrols': async () => (await importPage()).removed,
		'export of personal data': async () => (await import('./testing/personalDataFile.ts')).personalDataFile(comp.id),
		Borttagna: page('admin/[slug]/patrols/removed'),
		'the removed members in their patrol’s form': async () => ((await form101()) as { removedMembers: unknown }).removedMembers,
		'“Ångra” right after a removal': async () => {
			const [gone] = (await removedIn(comp.id)).patrols;
			return ((await page('admin/[slug]/patrols', `?removed=${gone.id}`)()) as { undo: unknown }).undo;
		}
	};
	/** For organisers: says why it isn't there. */
	const REMOVED = { status: 404, body: { message: expect.stringContaining('Patrullen är borttagen') } };
	/** Addresses of the removed patrol itself, and what they answer. Never its name. */
	const links: Record<string, { read: Read; answer: unknown }> = {
		'manage link': { read: () => page('m/[token]', '', { token: leaves.manageToken })(), answer: { status: 410 } },
		'follow link': { read: () => page('folj/[token]', '', { token: leaves.followToken })(), answer: { status: 410 } },
		'patrol pass': {
			read: async () => {
				const code = (await patrolCodeUrl('http://localhost', 'k', slug, leaves.number)).split('/p/')[1];
				return page('p/[code]', '', { code })();
			},
			answer: { patrol: null, removed: true }
		},
		form: { read: page('admin/[slug]/patrols/[nr]/edit', '', { nr: '103' }), answer: REMOVED },
		'HQ’s page': { read: page('admin/[slug]/patrol/[nr]', '', { nr: '103' }), answer: REMOVED }
	};

	/** What phones that have not heard about the removal send, and the answers. They say what is so already, so nothing changes. */
	let gone: { patrolId: string; conflictId: string; seen: string };
	const replies: Record<string, { read: Read; answer: object }> = {
		'to a report': {
			read: command('station', 1, () => ({ type: 'SetScore', payload: { patrolId: gone.patrolId, itemId, value: 20, style: null } })),
			answer: { result: 'duplicate', patrolRemoved: true }
		},
		'to a report that differs': {
			read: command('lead', 1, () => ({ type: 'SetScore', payload: { patrolId: gone.patrolId, itemId, value: 19, style: null } })),
			answer: { result: 'conflict', patrolRemoved: true }
		},
		'to a status': {
			read: command('desk', 1, () => ({ type: 'SetStatus', payload: { patrolId: gone.patrolId, status: 'active' } })),
			answer: { result: 'duplicate', patrolRemoved: true }
		},
		'to a lead’s decision': {
			read: deed(() => ({ type: 'Decide', conflictId: gone.conflictId, seen: gone.seen, choice: { use: 'report', deviceId: grants.lead.deviceId } })),
			answer: { ok: false, code: 'gone' }
		},
		'to a lead’s correction': {
			read: deed(() => ({ type: 'Correct', patrolId: gone.patrolId, itemId, baseVersion: 1, seen: gone.seen, value: 1, style: null })),
			answer: { ok: false, code: 'gone' }
		}
	};

	/** What a place shows, as plain data without what differs from one moment to the next. */
	async function shown(read: Read): Promise<unknown> {
		// Kept for up to 30 seconds on public pages, by design. The ceremony's own memory is not cleared: it must notice.
		const g = globalThis as unknown as { __compCache?: Map<string, unknown>; __liveResultsCache?: Map<string, unknown> };
		g.__compCache?.clear();
		g.__liveResultsCache?.clear();
		const value = await read();
		return typeof value === 'string' ? value : JSON.parse(JSON.stringify(value, (k, v) => (VOLATILE.has(k) ? undefined : v)));
	}
	const readAll = async (reads: Record<string, Read>) => {
		const out: Record<string, unknown> = {};
		for (const [name, read] of Object.entries(reads)) out[name] = await shown(read);
		return out;
	};
	const answerOf = (read: Read) => shown(read).catch((e) => e);
	const by = () => ({ via: 'organiser' as const, userId: user });
	const register = async (patrolName: string, scout: string) => {
		const made = await registerPatrol(comp.id, {
			patrolName,
			troop: `${patrolName}s kår`,
			trackId,
			members: [{ firstName: scout, lastName: 'Påhittad', isLeader: true }],
			contactIsLeader: false,
			contactName: `Kontakt ${patrolName}`,
			contactPhone: '070-1',
			contactEmail: 'kontakt@example.org'
		});
		if (!made.ok) throw new Error(made.reason);
		return made;
	};
	const idOf = async (number: number) =>
		(await db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id))).find((p) => p.number === number)!.id;
	const report = (patrolId: string, who: keyof typeof grants, value: number) =>
		submitReport({ competitionId: comp.id, patrolId, itemId, deviceId: grants[who].deviceId, raw: { value, style: null }, note: `${MARKER} ${value}` });
	const memberOf101 = async () => (await db.select().from(schema.memberWithRemoved)).find((m) => m.firstName === MARKER && m.lastName === 'Extra')!.id;

	beforeAll(async () => {
		[{ id: user }] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-re-${run}`, name: 'Ägare Påhittad' })
			.returning();
		await db.insert(schema.siteAdmin).values({ userId: user, grantedBy: 'test', reason: 'Läser sidorna i ett test' });
		[{ id: seriesId }] = await db
			.insert(schema.series)
			.values({ slug: `serie-${run}`, name: 'Testserien' })
			.returning();
		await db.insert(schema.seriesMember).values({ seriesId, userId: user, role: 'owner' });
		[comp] = await db
			.insert(schema.competition)
			.values({
				slug,
				name: 'Överallttest',
				startDate: '2099-05-15',
				endDate: '2099-05-15',
				status: 'live',
				registrationOpen: true,
				maxPatrols: 20,
				feePerPatrol: 100,
				publicResults: true,
				stationResultsLive: true,
				followEnabled: true,
				followShowScores: true,
				patrolCodeKey: 'k',
				seriesId,
				editionYear: 2099
			})
			.returning();
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: user, role: 'owner' });
		[{ id: hq }] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-re-hq-${run}`, name: 'Ledning Påhittad' })
			.returning();
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: hq, role: 'hq' });
		[{ id: trackId }, { id: spareTrack }] = await db
			.insert(schema.track)
			.values(['Spårare', 'Upptäckare'].map((name, i) => ({ competitionId: comp.id, name, sort: i + 1 })))
			.returning();
		[{ id: stationId }] = await db.insert(schema.station).values({ competitionId: comp.id, sort: 1, name: 'Knopar' }).returning();
		[{ id: itemId }] = await db
			.insert(schema.scoreItem)
			.values({ stationId, sort: 1, name: 'Knopar', mode: 'RANGE', min: 0, max: 20, styleEnabled: false })
			.returning();
		for (const [who, role, lead] of [
			['station', 'station_volunteer', false],
			['lead', 'station_volunteer', true],
			['desk', 'startfinish', false]
		] as const) {
			const secret = randomBytes(16).toString('base64url');
			await db
				.insert(schema.invite)
				.values({ competitionId: comp.id, stationId: role === 'startfinish' ? null : stationId, role, lead, secretHash: await sha256(secret) });
			const { privateKey, publicJwk } = await generateDeviceKey();
			grants[who] = { ...(await redeemInvite({ secret, displayName: `Telefon ${who}`, publicJwk })), privateKey };
		}
		// In contact already, or reading a phone's pack would change what HQ sees.
		await db.update(schema.device).set({ lastSeenAt: new Date() }).where(eq(schema.device.competitionId, comp.id));
		stays = await register('Ekorrarna', 'Alva');
		await register('Vargarna', 'Bo');
		await report(await idOf(101), 'station', 8);
		await report(await idOf(102), 'station', 5);
	});
	afterAll(async () => {
		if (comp) await db.delete(schema.competition).where(eq(schema.competition.id, comp.id));
		if (seriesId) await db.delete(schema.series).where(eq(schema.series.id, seriesId));
		if (hq) await db.delete(schema.appUser).where(eq(schema.appUser.id, hq));
		if (user) await db.delete(schema.appUser).where(eq(schema.appUser.id, user));
	});

	it('are shown nowhere, and come back everywhere', async () => {
		const before = await readAll(places);

		leaves = await register(MARKER, MARKER);
		const id = await idOf(103);
		await inCompetition(withoutAccount(comp.id), async (c) => {
			const members = [
				{ firstName: 'Alva', lastName: 'Påhittad' },
				{ firstName: MARKER, lastName: 'Extra' }
			];
			await updatePatrol(c, await idOf(101), { members }, by());
			await updatePatrol(c, id, { paid: true }, by());
		});
		// The best score of all, so that every place in the results moves. Two phones differ: an open conflict.
		await report(id, 'station', 20);
		await report(id, 'lead', 19);
		await parkReport({
			competitionId: comp.id,
			patrolId: id,
			itemId,
			commandId: crypto.randomUUID(),
			incoming: { type: 'SetScore', reason: MARKER, deviceId: grants.station.deviceId, raw: { value: 3, style: null } }
		});
		await page('r/[slug]/ceremony', `?class=${trackId}&fresh=1`)(); // a new patrol alone doesn't change a ceremony
		const present = await readAll(places);
		const presentLinks: Record<string, unknown> = {};
		for (const [name, l] of Object.entries(links)) presentLinks[name] = await shown(l.read);
		for (const name of Object.keys(places)) expect(present[name], `${name} shows nothing about them, so it proves nothing`).not.toEqual(before[name]);

		const open = (await listConflicts(comp.id)).find((c) => c.patrolId === id)!;
		gone = { patrolId: id, conflictId: open.id, seen: open.seen };
		await inCompetition(withoutAccount(comp.id), async (c) => {
			await updatePatrol(c, await idOf(101), { members: [{ firstName: 'Alva', lastName: 'Påhittad' }] }, by());
			expect(await removePatrol(c, id, by())).toBe('removed');
		});
		const removed = await readAll(places);
		for (const name of Object.keys(places)) {
			expect(JSON.stringify(removed[name]), name).not.toContain(MARKER);
			expect(removed[name], name).toEqual(before[name]);
		}
		for (const [name, l] of Object.entries(links)) {
			const answer = await answerOf(l.read);
			expect(answer, name).toMatchObject(l.answer as object);
			expect(JSON.stringify([answer, (answer as { body?: unknown }).body]), name).not.toContain(MARKER);
		}
		for (const [name, { read, answer }] of Object.entries(replies)) {
			const reply = await read();
			expect(reply, `the reply ${name}`).toMatchObject(answer);
			expect(JSON.stringify(reply), `the reply ${name}`).not.toContain(MARKER);
		}
		for (const [name, read] of Object.entries(includes)) expect(JSON.stringify(await shown(read)), name).toContain(MARKER);

		const extra = await memberOf101();
		await inCompetition(
			withoutAccount(comp.id),
			async (c) => {
				expect(await restorePatrol(c, id)).toMatchObject({ result: 'restored' });
				expect(await restoreMember(c, extra)).toBe('restored');
			},
			{ lock: 'edit' }
		);
		const restored = await readAll(places);
		for (const name of Object.keys(places)) expect(restored[name], name).toEqual(present[name]);
		for (const [name, l] of Object.entries(links)) expect(await shown(l.read), name).toEqual(presentLinks[name]);
	}, 60_000);

	it('every page is listed here, or excused', () => {
		const PATROLLESS: Record<string, string> = {
			'[slug]': 'goes on to /t',
			'admin/new': 'a competition that isn’t there yet',
			'admin/o/[id]': 'an organisation and who represents it',
			'admin/[slug]/anonymise': 'counts removed ones on purpose (anonymisePage.db.test.ts)',
			'admin/[slug]/invites': 'phones and codes',
			'admin/[slug]/live/paper': 'asks for a number (removed.db.test.ts)',
			'admin/[slug]/messages': 'messages and phones',
			'admin/[slug]/next-edition': 'dates and the setup',
			'admin/[slug]/patrols/new': 'an empty form; its number counts removed ones on purpose (removal.db.test.ts)',
			'admin/[slug]/print/leads': 'codes for station leads',
			'admin/[slug]/print/signs': 'station numbers and names',
			'admin/[slug]/print/volunteers': 'codes for volunteers',
			'arkiverad/[slug]': 'after the removal of personal data: the competition’s name',
			'j/[secret]': 'an invite',
			login: 'no competition',
			personuppgifter: 'the competition’s name',
			'site-admin/audit': 'the audit log has no names',
			'site-admin/o': 'organisations outside Scoutnet',
			'site-admin/o/[id]': 'an organisation and who represents it',
			'site-admin/u/[memberNo]': 'a user and their roles'
		};
		const listed = [...folders];
		const all = [...PAGES.keys()];
		expect(all.filter((folder) => !listed.includes(folder) && !(folder in PATROLLESS))).toEqual([]);
		// No excuse for what is listed, or gone.
		expect(Object.keys(PATROLLESS).filter((folder) => listed.includes(folder) || !all.includes(folder))).toEqual([]);
	});

	it('keep a class and a station from being deleted, and the message says where to look', async () => {
		const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
		const { deleteStation, saveStation } = await import('./stations.ts');
		const { id } = await inCompetition(withoutAccount(comp.id), (c) => createPatrol(c, { name: MARKER, trackId: spareTrack }, by()), { lock: 'edit' });
		const [station] = await db.insert(schema.station).values({ competitionId: comp.id, sort: 2, name: 'Eld' }).returning();
		const [item] = await db
			.insert(schema.scoreItem)
			.values({ stationId: station.id, sort: 1, name: 'Eld', mode: 'RANGE', min: 0, max: 20, styleEnabled: false })
			.returning();
		await submitReport({ competitionId: comp.id, patrolId: id, itemId: item.id, deviceId: grants.station.deviceId, raw: { value: 3, style: null } });
		await inCompetition(withoutAccount(comp.id), (c) => removePatrol(c, id, by()));

		const url = `http://localhost/admin/${slug}/settings`;
		const request = new Request(url, { method: 'POST', body: new URLSearchParams({ id: spareTrack }) });
		const res = await settings.actions.removeTrack({ ...event('/'), request });
		expect(res).toMatchObject({ status: 400, data: { errors: { tracks: expect.stringContaining('Borttagna') } } });
		expect((await deleteStation(withoutAccount(comp.id), station.id))?.message).toContain('Borttagna');
		const without = { ...station, customCode: '', trackIds: [], items: [] };
		expect(await saveStation(withoutAccount(comp.id), without as never)).toMatchObject({ ok: false });
		expect(await db.select().from(schema.scoreItem).where(eq(schema.scoreItem.id, item.id))).toHaveLength(1);
	});

	it('keep the station they start at, which only present patrols lose with it', async () => {
		const { deleteStation } = await import('./stations.ts');
		const [station] = await db.insert(schema.station).values({ competitionId: comp.id, sort: 3, name: 'Bäcken' }).returning();
		const startsAt = async (id: string) =>
			(await db.select({ at: schema.patrolWithRemoved.startStationId }).from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, id)))[0].at;
		const { id } = await inCompetition(withoutAccount(comp.id), (c) => createPatrol(c, { name: MARKER }, by()), { lock: 'edit' });
		await db.update(schema.patrolWithRemoved).set({ startStationId: station.id, startLocked: true }).where(eq(schema.patrolWithRemoved.id, id));
		await inCompetition(withoutAccount(comp.id), (c) => removePatrol(c, id, by()));

		expect(await deleteStation(withoutAccount(comp.id), station.id)).toEqual({
			status: 400,
			message: 'En borttagen patrull startar vid Bäcken. Se Borttagna under Patruller.'
		});
		await inCompetition(withoutAccount(comp.id), (c) => restorePatrol(c, id), { lock: 'edit' });
		expect(await startsAt(id)).toBe(station.id);
		expect(await deleteStation(withoutAccount(comp.id), station.id)).toBeNull();
		expect(await startsAt(id)).toBeNull();
	});
});
