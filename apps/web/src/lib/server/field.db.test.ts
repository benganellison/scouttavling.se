/**
 * Integration test against the dev/CI database: signed commands from a real (test) phone through
 * syncCommands — accepted and duplicate, a "pending" placeholder left by a crash is processed again
 * (never answered as a rejection), a closed competition keeps late reports for HQ, and one phone
 * cannot park more than MAX_OPEN_QUARANTINE reports. All data is invented and removed afterwards.
 */
import 'fake-indexeddb/auto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

const SLUG = 'vt-field-sync-test';

describe.skipIf(!ok)('field sync commands (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { and, eq } = await import('drizzle-orm');
	const { randomToken, sha256 } = await import('./auth.ts');
	const { redeemInvite } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { syncCommands } = await import('./field/commands.ts');
	const { generateDeviceKey, signCommand, uuidv7 } = await import('#lib/field/protocol.ts');
	const { buildSnapshot } = await import('./field/snapshot.ts');
	const { FieldDB } = await import('#lib/field/db.ts');
	const { SyncEngine } = await import('#lib/field/sync.ts');
	const { PhoneReports, ReportView } = await import('#lib/field/reports.ts');
	const { listConflicts, listParked } = await import('./reports.ts');
	const { correctScore, decideConflict, decideParked, submitReport, withdrawReport } = await import('./testing/reports.ts');

	let compId = '';
	let itemId = '';
	let secondItem = '';
	let stationId = '';
	const patrolIds: string[] = [];
	let key: Awaited<ReturnType<typeof generateDeviceKey>>;
	let deviceId = '';
	let grant = '';
	let seq = 0;

	const ctx = () =>
		authenticateDevice(new Request(`http://localhost/api/v1/field/${SLUG}/sync/commands`, { headers: { authorization: `Grant ${grant}` } }), SLUG);
	const comment = (patrolId: string, note: string | null) =>
		signCommand(key.privateKey, {
			commandId: uuidv7(),
			deviceId,
			deviceSeq: ++seq,
			baseVersion: null,
			clientNow: new Date().toISOString(),
			prev: null,
			type: 'SetNote',
			payload: { patrolId, itemId, note }
		});
	const score = (patrolId: string, value: number, commandId = uuidv7()) =>
		signCommand(key.privateKey, {
			commandId,
			deviceId,
			deviceSeq: ++seq,
			baseVersion: null,
			clientNow: new Date().toISOString(),
			prev: null,
			type: 'SetScore',
			payload: { patrolId, itemId, value, style: null }
		});

	const withdrawal = (patrolId: string) =>
		signCommand(key.privateKey, {
			commandId: uuidv7(),
			deviceId,
			deviceSeq: ++seq,
			baseVersion: null,
			clientNow: new Date().toISOString(),
			prev: null,
			type: 'VoidScore',
			payload: { patrolId, itemId }
		});

	beforeAll(async () => {
		await db.delete(schema.competition).where(eq(schema.competition.slug, SLUG));
		const [comp] = await db
			.insert(schema.competition)
			.values({ slug: SLUG, name: 'Synktest', startDate: '2099-05-15', endDate: '2099-05-15', status: 'live', patrolCodeKey: 'k' })
			.returning();
		compId = comp.id;
		const [station] = await db.insert(schema.station).values({ competitionId: compId, sort: 1, name: 'Kontroll 1' }).returning();
		const [item] = await db
			.insert(schema.scoreItem)
			.values({ stationId: station.id, sort: 1, name: 'Kontroll 1', mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false })
			.returning();
		itemId = item.id;
		stationId = station.id;
		const [second] = await db
			.insert(schema.scoreItem)
			.values({ stationId, sort: 2, name: 'Extra', mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false })
			.returning();
		secondItem = second.id;
		const patrols = await db
			.insert(schema.patrolWithRemoved)
			.values([1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) => ({ competitionId: compId, number: 100 + n, name: `Patrull ${n}`, troop: 'Testkåren' })))
			.returning();
		patrolIds.push(...patrols.map((p) => p.id));
		const secret = randomToken(16);
		await db.insert(schema.invite).values({ competitionId: compId, stationId: station.id, role: 'station_volunteer', secretHash: await sha256(secret) });
		key = await generateDeviceKey();
		const joined = await redeemInvite({ secret, displayName: 'Testtelefon', publicJwk: key.publicJwk });
		grant = joined.grant;
		deviceId = joined.deviceId;
	});

	afterAll(async () => {
		await db.delete(schema.competition).where(eq(schema.competition.id, compId));
	});

	it('accepts a signed score once and answers a resend as a duplicate', async () => {
		const jws = await score(patrolIds[0], 17);
		const first = await syncCommands(await ctx(), [jws]);
		expect(first.results[0]).toMatchObject({ result: 'accepted', version: 1 });
		const again = await syncCommands(await ctx(), [jws]);
		expect(again.results[0].result).toBe('duplicate');
		const [s] = await db
			.select()
			.from(schema.score)
			.where(and(eq(schema.score.patrolId, patrolIds[0]), eq(schema.score.itemId, itemId)));
		expect(s.points).toBe(17);
	});

	it('a report for a removed patrol are kept; for one that is permanently deleted, not even what was sent', async () => {
		const { deletePatrolForever, removePatrol, restorePatrol } = await import('./patrols.ts');
		const [{ id }] = await db.insert(schema.patrolWithRemoved).values({ competitionId: compId, number: 150, name: 'Borttagna' }).returning();
		const by = { via: 'organiser' as const, userId: null };
		await inCompetition(withoutAccount(compId), (c) => removePatrol(c, id, by));
		expect((await syncCommands(await ctx(), [await score(id, 11)])).results[0]).toMatchObject({ result: 'accepted' });
		await inCompetition(withoutAccount(compId), (c) => restorePatrol(c, id), { lock: 'edit' });
		const [s] = await db.select().from(schema.score).where(eq(schema.score.patrolId, id));
		expect(s).toMatchObject({ points: 11, state: 'active' });
		expect((await db.select().from(schema.patrol).where(eq(schema.patrol.id, id)))[0].status).toBe('active');

		await inCompetition(
			withoutAccount(compId),
			async (c) => {
				await removePatrol(c, id, by);
				await deletePatrolForever(c, id, { kind: 'cli', userId: null });
			},
			{ lock: 'edit' }
		);
		const late = uuidv7();
		const jws = await score(id, 12, late);
		expect((await syncCommands(await ctx(), [jws])).results[0]).toMatchObject({ result: 'rejected' });
		// Sent again: the same answer.
		expect((await syncCommands(await ctx(), [jws])).results[0]).toMatchObject({ result: 'rejected' });
		const stored = await db.select().from(schema.command).where(eq(schema.command.competitionId, compId));
		expect(stored.find((c) => c.id === late)).toMatchObject({ payload: {}, result: 'rejected' });
		expect(JSON.stringify(stored)).not.toContain(id);
	});

	it('the answer about a removed patrol says so, also when it is sent again, and no longer after a restore', async () => {
		const { removePatrol, restorePatrol } = await import('./patrols.ts');
		const [{ id }] = await db.insert(schema.patrolWithRemoved).values({ competitionId: compId, number: 151, name: 'Hemligheten' }).returning();
		const [{ inviteId }] = await db.select().from(schema.device).where(eq(schema.device.id, deviceId));
		const [other] = await db
			.insert(schema.device)
			.values({ competitionId: compId, inviteId, role: 'station_volunteer', stationIds: [stationId], displayName: 'Den andra', publicJwk: { kty: 'EC' } })
			.returning();
		const send = async (...jws: string[]) => (await syncCommands(await ctx(), jws)).results;
		const before = await score(id, 5);
		expect((await send(before))[0]).not.toHaveProperty('patrolRemoved');
		await inCompetition(withoutAccount(compId), (c) => removePatrol(c, id, { via: 'organiser', userId: null }));

		const change = await score(id, 7);
		const same = await score(id, 7);
		const note = await comment(id, 'Hej');
		const first = await send(change, same, note);
		expect(first).toMatchObject([
			{ result: 'accepted', version: 2, patrolRemoved: true },
			{ result: 'duplicate', version: 2, patrolRemoved: true },
			{ result: 'accepted', patrolRemoved: true }
		]);
		// The answer was lost, and the phone sends everything again.
		expect(await send(change, same, note)).toMatchObject(first.map(() => ({ result: 'duplicate', patrolRemoved: true })));

		// Somebody else's report stands: a conflict, and the same answer when it is sent again.
		await send(await withdrawal(id));
		await submitReport({ competitionId: compId, patrolId: id, itemId, deviceId: other.id, raw: { value: 3, style: null } });
		const differs = await score(id, 9);
		const conflict = (await send(differs))[0];
		expect(conflict).toMatchObject({ result: 'conflict', server: { points: 3 }, patrolRemoved: true });
		expect((await send(differs))[0]).toEqual(conflict);
		expect(JSON.stringify([first, conflict])).not.toContain('Hemligheten');

		await inCompetition(withoutAccount(compId), (c) => restorePatrol(c, id), { lock: 'edit' });
		expect((await send(await score(id, 9)))[0]).not.toHaveProperty('patrolRemoved');
		await db.delete(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, id)); // its open conflict is not for the tests below
	});

	it('the desk hears it too when it sets the status', async () => {
		const { removePatrol } = await import('./patrols.ts');
		const [{ id }] = await db.insert(schema.patrolWithRemoved).values({ competitionId: compId, number: 152, name: 'Statusen' }).returning();
		await inCompetition(withoutAccount(compId), (c) => removePatrol(c, id, { via: 'organiser', userId: null }));
		const secret = randomToken(16);
		await db.insert(schema.invite).values({ competitionId: compId, role: 'startfinish', secretHash: await sha256(secret) });
		const deskKey = await generateDeviceKey();
		const desk = await redeemInvite({ secret, displayName: 'Start och mål', publicJwk: deskKey.publicJwk });
		const request = new Request('http://localhost/', { headers: { authorization: `Grant ${desk.grant}` } });
		const status = await signCommand(deskKey.privateKey, {
			commandId: uuidv7(),
			deviceId: desk.deviceId,
			deviceSeq: 1,
			baseVersion: null,
			clientNow: new Date().toISOString(),
			prev: null,
			type: 'SetStatus',
			payload: { patrolId: id, status: 'finished' }
		});
		const { results } = await syncCommands(await authenticateDevice(request, SLUG), [status]);
		expect(results).toMatchObject([{ result: 'accepted', patrolRemoved: true }]);
	});

	it('a signed comment is saved on the report, once', async () => {
		const jws = await comment(patrolIds[0], 'Blåste ner');
		expect((await syncCommands(await ctx(), [jws])).results[0]).toMatchObject({ result: 'accepted', version: 1 });
		expect((await syncCommands(await ctx(), [jws])).results[0].result).toBe('duplicate');
		const rows = await db.select().from(schema.report).where(eq(schema.report.patrolId, patrolIds[0]));
		expect(rows.map((r) => [r.points, r.note, r.rev])).toEqual([[17, 'Blåste ner', 1]]);
		const none = await syncCommands(await ctx(), [await comment(patrolIds[4], 'Fel')]);
		expect(none.results[0].result).toBe('rejected');
	});

	it('a comment that is too long, or for another station, is refused', async () => {
		expect((await syncCommands(await ctx(), [await comment(patrolIds[0], 'x'.repeat(501))])).results[0].result).toBe('rejected');
		const [other] = await db.insert(schema.station).values({ competitionId: compId, sort: 2, name: 'Kontroll 2' }).returning();
		const [item] = await db
			.insert(schema.scoreItem)
			.values({ stationId: other.id, sort: 1, name: 'Annan', mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false })
			.returning();
		const jws = await signCommand(key.privateKey, {
			commandId: uuidv7(),
			deviceId,
			deviceSeq: ++seq,
			baseVersion: null,
			clientNow: new Date().toISOString(),
			prev: null,
			type: 'SetNote',
			payload: { patrolId: patrolIds[0], itemId: item.id, note: 'Hej' }
		});
		expect((await syncCommands(await ctx(), [jws])).results[0]).toMatchObject({ result: 'rejected', reason: 'Kontrollen ingår inte i din behörighet' });
	});

	describe('what the first phone hears about a conflict, asking only for changes', () => {
		let other = '';
		let watcher: Awaited<ReturnType<typeof ctx>>;
		let cursor = 0;
		beforeAll(async () => {
			const [{ inviteId }] = await db.select({ inviteId: schema.device.inviteId }).from(schema.device).where(eq(schema.device.id, deviceId));
			const [d] = await db
				.insert(schema.device)
				.values({ competitionId: compId, inviteId, role: 'station_volunteer', stationIds: [stationId], displayName: 'Andra', publicJwk: { kty: 'EC' } })
				.returning();
			other = d.id;
			const me = await ctx();
			const [w] = await db
				.insert(schema.device)
				.values({ competitionId: compId, inviteId, role: 'station_volunteer', stationIds: [stationId], displayName: 'Tredje', publicJwk: { kty: 'EC' } })
				.returning();
			watcher = { ...me, device: w };
		});
		const from = (patrolId: string, item = itemId) => ({ competitionId: compId, patrolId, itemId: item, deviceId: other });
		const report = (patrolId: string, value: number, item = itemId, device = other) =>
			submitReport({ ...from(patrolId, item), deviceId: device, raw: { value, style: null } });
		/** What a pull since the last one gives: the conflicts, or null for "unchanged". */
		async function pull(c = ctx(), since = cursor) {
			const s = await buildSnapshot(await c, since);
			if ((await c).device.id === deviceId) cursor = s.cursor;
			return s.unchanged ? null : { conflicts: s.conflicts!, scores: s.scores };
		}

		it('its beginning, and its end by withdrawal; an uninvolved phone gets no part of it', async () => {
			await syncCommands(await ctx(), [await score(patrolIds[4], 9)]);
			await pull();
			expect(await pull()).toBeNull();
			await report(patrolIds[4], 4);
			const opened = (await pull())!;
			expect(opened.conflicts).toMatchObject([
				{ patrolId: patrolIds[4], stationId, own: { note: null, values: [{ points: 9 }] }, others: [{ by: 'Andra', values: [{ itemId, points: 4 }] }] }
			]);
			const theirs = (await pull(Promise.resolve(watcher), 0))!;
			expect(theirs.conflicts).toEqual([]);
			expect(theirs.scores.find((s) => s.patrolId === patrolIds[4])).toMatchObject({ points: 9, by: 'Testtelefon', mine: false });
			expect(theirs.scores.every((s) => s.own === undefined)).toBe(true);
			expect(JSON.stringify(theirs)).not.toContain('Andra');
			await withdrawReport(from(patrolIds[4]));
			expect((await pull())!.conflicts).toEqual([]);
		});

		it('a third report, a decision about one of two items, and the end by HQ, also when no score changes; but not a comment', async () => {
			const p = patrolIds[5];
			for (const item of [itemId, secondItem]) await report(p, 9, item, deviceId);
			for (const item of [itemId, secondItem]) await report(p, 4, item);
			expect((await pull())!.conflicts).toHaveLength(1);
			await report(p, 5, itemId, watcher.device.id);
			expect((await pull())!.conflicts[0].others).toHaveLength(2);

			await syncCommands(await ctx(), [await comment(p, 'Till ledningen')]);
			expect(await pull()).toBeNull();

			const [hq] = await db.select({ id: schema.appUser.id }).from(schema.appUser).limit(1);
			await correctScore({ competitionId: compId, patrolId: p, itemId, raw: { value: 9, style: null }, baseVersion: 1, by: { kind: 'hq', userId: hq.id } });
			// The third phone's report was only about the item HQ has decided.
			expect((await pull())!.conflicts[0].others.map((o) => o.by)).toEqual(['Andra']);
			const c = (await listConflicts(compId)).find((x) => x.patrolId === p)!;
			await decideConflict(compId, c.id, { use: 'report', deviceId }, c.seen, { kind: 'hq', userId: hq.id });
			expect((await pull())!.conflicts).toEqual([]);
		});

		it('a report made offline has the time it was made, not when it was sent', async () => {
			const p = patrolIds[6];
			const made = new Date(Date.now() - 5 * 60_000).toISOString();
			const jws = await signCommand(key.privateKey, {
				commandId: uuidv7(),
				deviceId,
				deviceSeq: ++seq,
				baseVersion: null,
				clientNow: made,
				prev: null,
				type: 'SetScore',
				payload: { patrolId: p, itemId, value: 3, style: null }
			});
			await syncCommands(await ctx(), [jws]);
			const s = (await pull())!.scores.find((x) => x.patrolId === p)!;
			expect(s).toMatchObject({ madeAt: made, own: { points: 3, at: made }, fromMe: true });
			expect(Date.parse(s.at)).toBeGreaterThan(Date.parse(made) + 4 * 60_000);
		});
	});

	/** The phone's own engine and rows against the real server functions. */
	it.each([
		['unchanged', 7, undefined],
		['with a note', 8, 'Jag räknade två gånger']
	] as const)('HQ picked the other report, and mine is sent again %s: the conflict does not come back to stay', async (_name, n, note) => {
		const p = patrolIds[n];
		const phoneDb = new FieldDB(`field-db-test-${uuidv7()}`);
		await phoneDb.grants.put({
			slug: SLUG,
			grant,
			deviceId,
			privateKey: key.privateKey,
			publicJwk: key.publicJwk,
			displayName: 'Testtelefon',
			role: 'station_volunteer',
			stations: [stationId],
			exp: Math.floor(Date.now() / 1000) + 3600,
			nextSeq: seq + 1,
			lastHash: null,
			joinedAt: Date.now(),
			stationId
		});
		const fetch = (async (url: string, init?: RequestInit) => {
			if (String(url).endsWith('/sync/commands')) return Response.json(await syncCommands(await ctx(), JSON.parse(String(init!.body)).commands));
			const since = /since=(\d+)/.exec(String(url))?.[1];
			return Response.json(await buildSnapshot(await ctx(), since === undefined ? null : Number(since)));
		}) as typeof globalThis.fetch;
		const engine = new SyncEngine(phoneDb, SLUG, fetch);
		const mine = new PhoneReports(phoneDb, SLUG);
		const conflicts = async () => {
			const { pack } = (await phoneDb.packs.get(SLUG))!;
			const rows = { scores: await phoneDb.scores.toArray(), outbox: await phoneDb.outbox.toArray(), statuses: [] };
			return new ReportView({ ...pack, ...rows, slug: SLUG, displayName: 'Testtelefon' }).conflictCount;
		};
		const save = (value: number, text?: string) => mine.save(p, [{ itemId, value, style: null, note: text }]);

		const [{ inviteId }] = await db.select({ inviteId: schema.device.inviteId }).from(schema.device).where(eq(schema.device.id, deviceId));
		const [other] = await db
			.insert(schema.device)
			.values({ competitionId: compId, inviteId, role: 'station_volunteer', stationIds: [stationId], displayName: 'Vald', publicJwk: { kty: 'EC' } })
			.returning();
		await submitReport({ competitionId: compId, patrolId: p, itemId, deviceId: other.id, raw: { value: 8, style: null } });
		await engine.run();
		await save(5);
		await engine.run();
		expect(await conflicts()).toBe(1);
		const c = (await listConflicts(compId)).find((x) => x.patrolId === p)!;
		const [hq] = await db.select({ id: schema.appUser.id }).from(schema.appUser).limit(1);
		await decideConflict(compId, c.id, { use: 'report', deviceId: other.id }, c.seen, { kind: 'hq', userId: hq.id });
		await engine.run();
		expect(await conflicts()).toBe(0);

		await save(5, note);
		await engine.run();
		seq = (await phoneDb.grants.get(SLUG))!.nextSeq;
		expect(await conflicts()).toBe(0);
		const [row] = await phoneDb.scores.where('key').equals(`${SLUG}|${p}|${itemId}`).toArray();
		expect(row).toMatchObject({ conflict: null, local: null, server: { points: 8, by: 'Vald', fromMe: false, own: { points: 5 } } });
		const [report] = await db
			.select({ note: schema.report.note })
			.from(schema.report)
			.where(and(eq(schema.report.patrolId, p), eq(schema.report.deviceId, deviceId)));
		expect(report.note).toBe(note ?? null);
	});

	it('processes a command again when a crash left only its pending placeholder', async () => {
		const commandId = uuidv7();
		const jws = await score(patrolIds[1], 12, commandId);
		await db.insert(schema.command).values({
			id: commandId,
			competitionId: compId,
			deviceId,
			deviceSeq: seq,
			type: 'SetScore',
			payload: {},
			clientAt: new Date(),
			result: 'rejected',
			resultDetail: { pending: true }
		});
		const r = await syncCommands(await ctx(), [jws]);
		expect(r.results[0]).toMatchObject({ result: 'accepted' });
		const [row] = await db.select().from(schema.command).where(eq(schema.command.id, commandId));
		expect(row.result).toBe('accepted');
	});

	it('keeps a late report for HQ when the competition is closed, up to the per-phone limit', async () => {
		await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, compId));
		const late = await syncCommands(await ctx(), [await score(patrolIds[2], 9)]);
		expect(late.results[0]).toMatchObject({ result: 'quarantined', reason: 'Tävlingen är avslutad' });
		const scored = await db.select().from(schema.score).where(eq(schema.score.patrolId, patrolIds[2]));
		expect(scored).toHaveLength(0);
		const open = await db
			.select()
			.from(schema.scoreConflict)
			.where(and(eq(schema.scoreConflict.competitionId, compId), eq(schema.scoreConflict.kind, 'quarantine')));
		expect(open).toHaveLength(1);
		expect(open[0].incoming).toMatchObject({ deviceId, reason: 'Tävlingen är avslutad', raw: { value: 9 } });

		// A comment is no score to approve: it is kept with the command only, and asked about again gets the same answer.
		const note = await comment(patrolIds[2], 'Sen kommentar');
		for (let i = 0; i < 2; i++) expect((await syncCommands(await ctx(), [note])).results[0].result).toBe('quarantined');
		expect(await db.select().from(schema.scoreConflict).where(eq(schema.scoreConflict.competitionId, compId))).toHaveLength(1);

		// Fill this phone's quarantine to the limit: the next late report is refused, not parked.
		await db.insert(schema.scoreConflict).values(
			Array.from({ length: 199 }, () => ({
				competitionId: compId,
				patrolId: patrolIds[3],
				itemId,
				kind: 'quarantine' as const,
				existing: {},
				incoming: { type: 'SetScore' as const, deviceId, reason: 'test' }
			}))
		);
		const full = await syncCommands(await ctx(), [await score(patrolIds[3], 5)]);
		expect(full.results[0].result).toBe('rejected');
		const count = await db.select().from(schema.scoreConflict).where(eq(schema.scoreConflict.competitionId, compId));
		expect(count).toHaveLength(200);
	});

	it('HQ uses the parked late report: applied and resolved together, and only once', async () => {
		const [parked] = await db
			.select()
			.from(schema.scoreConflict)
			.where(and(eq(schema.scoreConflict.competitionId, compId), eq(schema.scoreConflict.patrolId, patrolIds[2])));
		const [hq] = await db.select({ id: schema.appUser.id }).from(schema.appUser).limit(1);
		const { seen } = (await listParked(compId)).find((x) => x.id === parked.id)!;
		const first = await decideParked(compId, parked.id, 'use', seen, hq.id);
		expect(first).toMatchObject({ ok: true, message: 'Den nya poängen används.' });
		const [s] = await db.select().from(schema.score).where(eq(schema.score.patrolId, patrolIds[2]));
		expect(s.points).toBe(9);
		const [after] = await db.select().from(schema.scoreConflict).where(eq(schema.scoreConflict.id, parked.id));
		expect(after.status).toBe('resolved');
		expect(await decideParked(compId, parked.id, 'use', seen, hq.id)).toMatchObject({ ok: false, status: 404 });
	});
});
