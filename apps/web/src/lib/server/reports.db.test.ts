/**
 * Integration test against the real dev/CI database: the reports module (reports.ts): one test per
 * rule in ADR-0008 and ADR-0014, first reports arriving at once, and score writes racing with patrol updates (desk status, HQ edits) must never deadlock.
 * Skipped when no database is reachable. All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost' }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('reports, conflicts and scores (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { submitReport, withdrawReport, correctScore, decideConflict, decideParked, parkReport, listConflicts, listParked, openDecisions, reportsOfPhone } =
		await import('./reports.ts');
	const { loadFeed } = await import('./dashboard.ts');
	const { recordChange } = await import('./changes.ts');
	const { eq, and } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');
	const slug = `reports-test-${randomBytes(4).toString('hex')}`;

	let compId = '';
	let hq = '';
	let stationId = '';
	let nextPatrol = 100;
	/** Four score items at one station. */
	let items: string[] = [];
	const phone: Record<'anna' | 'erik' | 'cia', string> = { anna: '', erik: '', cia: '' };
	type Name = keyof typeof phone;

	beforeAll(async () => {
		const [user] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-${slug}`, name: 'Ledning Påhittad' })
			.returning();
		hq = user.id;
		const [comp] = await db
			.insert(schema.competition)
			.values({ slug, name: 'Rapporttest', startDate: '2027-05-15', endDate: '2027-05-15', status: 'live', patrolCodeKey: 'k' })
			.returning();
		compId = comp.id;
		const [st] = await db.insert(schema.station).values({ competitionId: compId, sort: 1, name: 'K1' }).returning();
		stationId = st.id;
		const rows = await db
			.insert(schema.scoreItem)
			.values([1, 2, 3, 4].map((n) => ({ stationId, sort: n, name: `Moment ${n}`, mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false })))
			.returning();
		items = rows.sort((a, b) => a.sort - b.sort).map((r) => r.id);
		const [invite] = await db.insert(schema.invite).values({ competitionId: compId, stationId, role: 'station_volunteer', secretHash: slug }).returning();
		for (const name of Object.keys(phone) as Name[]) {
			const [d] = await db
				.insert(schema.device)
				.values({ competitionId: compId, inviteId: invite.id, role: 'station_volunteer', stationIds: [stationId], displayName: name, publicJwk: { kty: 'EC' } })
				.returning();
			phone[name] = d.id;
		}
	});

	afterAll(async () => {
		if (compId) await db.delete(schema.competition).where(eq(schema.competition.id, compId));
		if (hq) await db.delete(schema.appUser).where(eq(schema.appUser.id, hq));
	});

	async function newPatrol() {
		const n = nextPatrol++;
		const [p] = await db
			.insert(schema.patrol)
			.values({ competitionId: compId, number: n, name: `P${n}`, troop: 'Testkåren' })
			.returning();
		const at = (item: number) => ({ competitionId: compId, patrolId: p.id, itemId: items[item - 1] });
		const report = (who: Name, item: number, value: number, time?: string) =>
			submitReport({ ...at(item), deviceId: phone[who], raw: { value, style: null }, at: time ? new Date(time) : null });
		const withdraw = (who: Name, item: number) => withdrawReport({ ...at(item), deviceId: phone[who] });
		const row = async (item: number) =>
			(
				await db
					.select()
					.from(schema.score)
					.where(and(eq(schema.score.patrolId, p.id), eq(schema.score.itemId, items[item - 1])))
			)[0];
		/** The score that counts, or null. */
		const score = async (item: number) => {
			const s = await row(item);
			return s?.state === 'active' ? s.points : null;
		};
		const correct = async (item: number, value: number, baseVersion?: number | null) =>
			correctScore({
				...at(item),
				raw: { value, style: null },
				baseVersion: baseVersion === undefined ? ((await row(item))?.version ?? null) : baseVersion,
				userId: hq
			});
		const conflict = async () => {
			const all = (await listConflicts(compId)).filter((c) => c.patrolId === p.id);
			expect(all.length).toBeLessThanOrEqual(1);
			return all[0] ?? null;
		};
		const decide = async (choice: Parameters<typeof decideConflict>[2]) => {
			const c = (await conflict())!;
			return decideConflict(compId, c.id, choice, c.seen, hq);
		};
		const choose = (who: Name, rest?: 'keep' | 'drop') => decide({ use: 'report', deviceId: phone[who], rest });
		return { id: p.id, number: n, at, report, withdraw, row, score, correct, conflict, decide, choose };
	}

	describe('before a decision', () => {
		it('the first report stands, and a differing one becomes a conflict with both names and times', async () => {
			const p = await newPatrol();
			expect(await p.report('anna', 1, 8, '2026-05-15T10:00:00Z')).toMatchObject({ result: 'accepted', version: 1 });
			expect(await p.report('erik', 1, 5, '2026-05-15T09:30:00Z')).toMatchObject({ result: 'conflict', server: { points: 8 } });
			expect(await p.score(1)).toBe(8);
			const c = (await p.conflict())!;
			expect(c.reports.map((r) => [r.name, r.reportedAt.toISOString(), r.values[0]?.points])).toEqual([
				['erik', '2026-05-15T09:30:00.000Z', 5],
				['anna', '2026-05-15T10:00:00.000Z', 8]
			]);
			expect((await openDecisions(compId)).some((d) => d.id === c.id)).toBe(true);
		});

		it('one conflict per patrol and station, however many items and volunteers', async () => {
			const p = await newPatrol();
			for (const n of [1, 2, 3]) await p.report('anna', n, 8);
			for (const n of [1, 2, 3]) await p.report('erik', n, 5);
			await p.report('cia', 1, 3);
			const c = (await p.conflict())!;
			expect(c.reports).toHaveLength(3);
			expect(c.items.map((i) => i.open)).toEqual([true, true, true]);
		});

		it('different items are no conflict: both count', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 2, 5);
			expect([await p.score(1), await p.score(2), await p.conflict()]).toEqual([8, 5, null]);
		});

		it("a volunteer changes their own report without a conflict, but never somebody else's", async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			expect(await p.report('anna', 1, 9)).toMatchObject({ result: 'accepted', version: 2 });
			expect(await p.conflict()).toBeNull();
			// "Skicka min igen" in an older app sends the same report again: still a conflict.
			expect(await p.report('erik', 1, 5)).toMatchObject({ result: 'conflict' });
			expect(await p.report('erik', 1, 5)).toMatchObject({ result: 'conflict' });
			expect(await p.withdraw('cia', 1)).toMatchObject({ result: 'rejected' });
			expect(await p.score(1)).toBe(9);
		});

		it('withdrawing either report closes the conflict, and the other one counts', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8, '2026-05-15T10:00:00Z');
			await p.report('erik', 1, 5, '2026-05-15T09:30:00Z');
			expect(await p.withdraw('anna', 1)).toMatchObject({ result: 'accepted' });
			expect([await p.score(1), await p.conflict()]).toEqual([5, null]);
			// The score is now Erik's, with his time.
			expect(await p.row(1)).toMatchObject({ deviceId: phone.erik, scoredAt: new Date('2026-05-15T09:30:00Z') });

			const q = await newPatrol();
			await q.report('anna', 1, 8);
			await q.report('erik', 1, 5);
			await q.withdraw('erik', 1);
			expect([await q.score(1), await q.conflict()]).toEqual([8, null]);
		});

		it('an agreeing report keeps the score when the first one is withdrawn', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			expect(await p.report('erik', 1, 8)).toMatchObject({ result: 'duplicate' });
			await p.withdraw('anna', 1);
			expect(await p.score(1)).toBe(8);
		});

		it('when everyone withdraws, the patrol has no score', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			await p.withdraw('anna', 1);
			await p.withdraw('erik', 1);
			expect([await p.score(1), await p.conflict()]).toEqual([null, null]);
			// Reported again: an ordinary first report.
			expect(await p.report('anna', 1, 7)).toMatchObject({ result: 'accepted' });
			expect(await p.score(1)).toBe(7);
		});
	});

	describe('HQ decides', () => {
		it('picks one report for the whole station', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8);
			for (const n of [1, 2]) await p.report('erik', n, 5);
			expect(await p.choose('erik')).toMatchObject({ ok: true });
			expect([await p.score(1), await p.score(2), await p.conflict()]).toEqual([5, 5, null]);
			const [done] = await db.select().from(schema.conflict).where(eq(schema.conflict.patrolId, p.id));
			expect(done).toMatchObject({ status: 'resolved', resolvedBy: hq });
		});

		it('must say what happens to scores the chosen report lacks', async () => {
			for (const [rest, left] of [
				['keep', 8],
				['drop', null]
			] as const) {
				const p = await newPatrol();
				for (const n of [1, 2, 3, 4]) await p.report('anna', n, 8);
				await p.report('erik', 1, 5);
				await p.report('erik', 2, 8);
				const erik = (await p.conflict())!.reports.find((r) => r.name === 'erik')!;
				expect(erik).toMatchObject({ missing: ['Moment 3', 'Moment 4'], partlyAgrees: true });
				expect(await p.choose('erik')).toMatchObject({ ok: false, status: 400 });
				expect(await p.score(1)).toBe(8);
				expect(await p.choose('erik', rest)).toMatchObject({ ok: true });
				expect([await p.score(1), await p.score(2), await p.score(3), await p.score(4)]).toEqual([5, 8, left, left]);
				expect(await p.conflict()).toBeNull();
			}
		});

		it('is stopped when the conflict has changed since it was shown', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			const shown = (await p.conflict())!;
			await p.report('erik', 1, 6);
			const choice = { use: 'report', deviceId: phone.erik } as const;
			expect(await decideConflict(compId, shown.id, choice, shown.seen, hq)).toMatchObject({ ok: false, status: 409 });
			expect(await p.score(1)).toBe(8);
			// Two people at once: one decides, the other is told.
			const now = (await p.conflict())!;
			const both = await Promise.all([1, 2].map(() => decideConflict(compId, now.id, choice, now.seen, hq)));
			expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
			expect(await p.score(1)).toBe(6);
		});

		it('a correction by hand closes the conflict, and one from an old page is refused', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			expect(await p.correct(1, 7, 99)).toEqual({ result: 'stale' });
			expect(await p.correct(1, 7)).toMatchObject({ result: 'accepted' });
			expect([await p.score(1), await p.conflict()]).toEqual([7, null]);
			// Typing the score that stands is a decision too.
			const q = await newPatrol();
			await q.report('anna', 1, 8);
			await q.report('erik', 1, 5);
			await q.correct(1, 8);
			expect([await q.score(1), await q.conflict()]).toEqual([8, null]);
		});

		it('a hand-typed item is left alone when a report is chosen for the others', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8);
			for (const n of [1, 2]) await p.report('erik', n, 5);
			await p.correct(1, 7);
			expect((await p.conflict())!.items.map((i) => i.open)).toEqual([false, true]);
			await p.choose('erik');
			expect([await p.score(1), await p.score(2)]).toEqual([7, 5]);
		});
	});

	describe('after a decision', () => {
		it('a later differing report is a new conflict for HQ, and the score stays', async () => {
			const p = await newPatrol();
			await p.correct(1, 7);
			expect(await p.report('anna', 1, 7)).toMatchObject({ result: 'duplicate' });
			expect(await p.conflict()).toBeNull();
			expect(await p.report('erik', 1, 5)).toMatchObject({ result: 'conflict', server: { points: 7 } });
			expect(await p.conflict()).toMatchObject({ decidedBefore: true });
			expect(await p.decide({ use: 'current' })).toMatchObject({ ok: true });
			expect([await p.score(1), await p.conflict()]).toEqual([7, null]);
		});

		it('withdrawing the chosen report keeps the score and asks HQ', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			await p.choose('erik');
			expect(await p.withdraw('erik', 1)).toMatchObject({ result: 'conflict' });
			expect(await p.score(1)).toBe(5);
			expect(await p.conflict()).toMatchObject({ decidedBefore: true });
			await p.decide({ use: 'none' });
			expect([await p.score(1), await p.conflict()]).toEqual([null, null]);
		});

		it('withdrawing the other report only shows in the feed', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			await p.choose('erik');
			expect(await p.withdraw('anna', 1)).toMatchObject({ result: 'accepted' });
			expect([await p.score(1), await p.conflict()]).toEqual([5, null]);
			expect((await loadFeed(compId, 5))[0]).toMatchObject({ patrolNumber: p.number, state: 'withdrawn', by: 'anna' });
		});

		it('an imported score with no report behind it is not replaced by a phone', async () => {
			const p = await newPatrol();
			await db.insert(schema.score).values({ ...p.at(1), points: 9, raw: { value: 9, style: null }, origin: 'admin' });
			expect(await p.report('anna', 1, 5)).toMatchObject({ result: 'conflict' });
			expect(await p.score(1)).toBe(9);
		});
	});

	it('quarantine: using a report is a decision, refused when the score has changed; an undo lets another report take over', async () => {
		const park = (p: Awaited<ReturnType<typeof newPatrol>>, incoming: Partial<Parameters<typeof parkReport>[0]['incoming']>) =>
			parkReport({ ...p.at(1), commandId: randomUUID(), incoming: { type: 'SetScore', deviceId: phone.cia, reason: 'test', ...incoming } });
		const parked = async (id: string) => (await listParked(compId)).find((x) => x.patrolId === id)!;

		const p = await newPatrol();
		await p.report('anna', 1, 8);
		await park(p, { raw: { value: 6, style: null } });
		const old = await parked(p.id);
		expect(old).toMatchObject({ quarantined: true, by: 'cia', current: { points: 8, by: 'anna' }, incoming: { points: 6 } });
		await p.report('anna', 1, 9);
		expect(await decideParked(compId, old.id, 'use', old.seen, hq)).toMatchObject({ ok: false, status: 409 });
		expect(await decideParked(compId, old.id, 'use', (await parked(p.id)).seen, hq)).toMatchObject({ ok: true });
		expect([await p.score(1), await p.conflict()]).toEqual([6, null]);
		expect(await decideParked(compId, old.id, 'use', '', hq)).toMatchObject({ ok: false, status: 404 });

		const q = await newPatrol();
		await q.report('cia', 1, 8);
		await q.report('erik', 1, 8);
		await park(q, { type: 'VoidScore' });
		const undo = await parked(q.id);
		await decideParked(compId, undo.id, 'use', undo.seen, hq);
		expect(await q.score(1)).toBe(8);
	});

	it('a phone learns which items it reported, and when its conflict is over', async () => {
		const p = await newPatrol();
		await p.report('anna', 1, 8);
		await p.report('erik', 1, 5);
		const key = `${p.id}|${items[0]}`;
		const of = async (who: Name) => {
			const r = await reportsOfPhone(phone[who], [stationId]);
			return [r.mine.has(key), r.contested.has(key)];
		};
		expect([await of('anna'), await of('erik'), await of('cia')]).toEqual([
			[true, true],
			[true, true],
			[false, false]
		]);
		await p.choose('anna');
		expect(await of('erik')).toEqual([true, false]);
	});

	it('two first reports at the same moment: one score, one conflict, no error', async () => {
		for (let n = 0; n < 10; n++) {
			const p = await newPatrol();
			const results = await Promise.all([p.report('anna', 1, 12), p.report('erik', 1, 15)]);
			expect(results.map((r) => r.result).sort()).toEqual(['accepted', 'conflict']);
			expect(await p.conflict()).not.toBeNull();
		}
		const p = await newPatrol();
		const same = await Promise.all([p.report('anna', 1, 9), p.report('erik', 1, 9)]);
		expect(same.map((r) => r.result).sort()).toEqual(['accepted', 'duplicate']);
	});

	it('score writes racing with patrol updates never deadlock', async () => {
		const patrols = await Promise.all(Array.from({ length: 10 }, newPatrol));
		// Like the start & finish desk / HQ edits: patrol row first, then a change_log entry.
		const deskUpdate = (patrolId: string) =>
			db.transaction(async (tx) => {
				await tx.select().from(schema.patrol).where(eq(schema.patrol.id, patrolId)).for('update');
				await tx.update(schema.patrol).set({ paid: true }).where(eq(schema.patrol.id, patrolId));
				await recordChange(tx, compId, 'patrol', patrolId);
			});
		const jobs: Promise<unknown>[] = [];
		for (let round = 0; round < 3; round++)
			for (const p of patrols) jobs.push(p.report('anna', 1, round), p.report('erik', 1, round + 1), p.correct(1, round), deskUpdate(p.id));
		const settled = await Promise.allSettled(jobs);
		expect(settled.filter((s) => s.status === 'rejected').map((s) => String((s as PromiseRejectedResult).reason))).toEqual([]);
	}, 20_000);

	it('withdrawing the Mål scan of the wrong patrol takes it back to På banan', async () => {
		const [mal] = await db.insert(schema.station).values({ competitionId: compId, sort: 9, name: 'Mål', role: 'finish' }).returning();
		const [malItem] = await db
			.insert(schema.scoreItem)
			.values({ stationId: mal.id, sort: 1, name: 'Mål', mode: 'CHECKIN', min: 0, max: 0, styleEnabled: false })
			.returning();
		const p = await newPatrol();
		await p.report('anna', 1, 5);
		const status = async () => (await db.select({ s: schema.patrol.status }).from(schema.patrol).where(eq(schema.patrol.id, p.id)))[0].s;
		expect(await status()).toBe('active');
		const scan = { competitionId: compId, patrolId: p.id, itemId: malItem.id, deviceId: phone.anna };
		await submitReport({ ...scan, raw: { value: 1, style: null } });
		expect(await status()).toBe('finished');
		await withdrawReport(scan);
		expect(await status()).toBe('active');
		const events = await db.select({ s: schema.statusEvent.status }).from(schema.statusEvent).where(eq(schema.statusEvent.patrolId, p.id));
		expect(events.map((e) => e.s).slice(-2)).toEqual(['finished', 'active']);
	});
});
