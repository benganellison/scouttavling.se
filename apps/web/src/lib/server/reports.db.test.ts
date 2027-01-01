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
	const { listConflicts, listParked, openDecisions, reportsOfPhone } = await import('./reports.ts');
	const { submitReport, withdrawReport, setNote, correctScore, decideConflict, decideParked, parkReport } = await import('./testing/reports.ts');
	const { loadFeed } = await import('./dashboard.ts');
	const { inCompetition, lockPatrols, recordChange } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { eq, and } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');
	const slug = `reports-test-${randomBytes(4).toString('hex')}`;

	let compId = '';
	let hq = '';
	const byHq = () => ({ kind: 'hq' as const, userId: hq });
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
			.insert(schema.patrolWithRemoved)
			.values({ competitionId: compId, number: n, name: `P${n}`, troop: 'Testkåren' })
			.returning();
		const at = (item: number) => ({ competitionId: compId, patrolId: p.id, itemId: items[item - 1] });
		const report = (who: Name, item: number, value: number, time?: string, note?: string) =>
			submitReport({ ...at(item), deviceId: phone[who], raw: { value, style: null }, at: time ? new Date(time) : null, note });
		const comment = (who: Name, item: number, note: string | null) => setNote({ ...at(item), deviceId: phone[who], note });
		const reportRows = async (who: Name) =>
			(
				await db
					.select()
					.from(schema.report)
					.where(and(eq(schema.report.patrolId, p.id), eq(schema.report.deviceId, phone[who])))
			).sort((a, b) => items.indexOf(a.itemId) - items.indexOf(b.itemId));
		/** The conflicts in the phone's pack that are about this patrol. */
		const packed = async (who: Name) => (await reportsOfPhone(phone[who], [stationId])).conflicts.filter((c) => c.patrolId === p.id);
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
				by: byHq()
			});
		const conflict = async () => {
			const all = (await listConflicts(compId)).filter((c) => c.patrolId === p.id);
			expect(all.length).toBeLessThanOrEqual(1);
			return all[0] ?? null;
		};
		const decide = async (choice: Parameters<typeof decideConflict>[2]) => {
			const c = (await conflict())!;
			return decideConflict(compId, c.id, choice, c.seen, byHq());
		};
		const choose = (who: Name, rest?: 'keep' | 'drop') => decide({ use: 'report', deviceId: phone[who], rest });
		return { id: p.id, number: n, at, report, comment, reportRows, packed, withdraw, row, score, correct, conflict, decide, choose };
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
			expect((await openDecisions(compId)).due.some((d) => d.id === c.id)).toBe(true);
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
			expect(await decideConflict(compId, shown.id, choice, shown.seen, byHq())).toMatchObject({ ok: false, status: 409 });
			expect(await p.score(1)).toBe(8);
			// Two people at once: one decides, the other is told.
			const now = (await p.conflict())!;
			const both = await Promise.all([1, 2].map(() => decideConflict(compId, now.id, choice, now.seen, byHq())));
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

	describe('the comment on a report', () => {
		it('is shown to HQ, and changes nothing else: a decision on what was shown before it goes through', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8, '2026-05-15T10:00:00Z');
			await p.report('erik', 1, 5, '2026-05-15T09:30:00Z');
			const shown = (await p.conflict())!;
			const before = [await p.row(1), await p.reportRows('erik')] as const;
			expect(await p.comment('erik', 1, '  Vi bytte nummer  ')).toMatchObject({ result: 'accepted' });
			const now = (await p.conflict())!;
			expect(now.seen).toBe(shown.seen);
			expect(now.reports.map((r) => [r.name, r.note])).toEqual([
				['erik', 'Vi bytte nummer'],
				['anna', null]
			]);
			expect([await p.row(1), (await p.reportRows('erik')).map((r) => ({ ...r, note: null }))]).toEqual(before);
			expect(await decideConflict(compId, shown.id, { use: 'report', deviceId: phone.erik }, shown.seen, byHq())).toMatchObject({ ok: true });
		});

		it('twice is the same as once, and empty clears it', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			expect(await p.comment('anna', 1, 'Regnade')).toMatchObject({ result: 'accepted' });
			expect(await p.comment('anna', 1, 'Regnade')).toMatchObject({ result: 'duplicate' });
			expect(await p.comment('anna', 1, '   ')).toMatchObject({ result: 'accepted' });
			expect((await p.reportRows('anna'))[0].note).toBeNull();
			expect(await p.comment('anna', 1, null)).toMatchObject({ result: 'duplicate' });
		});

		it('is saved when the conflict is over, and opens nothing', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			await p.choose('anna');
			const before = await p.reportRows('erik');
			expect(before[0].settled).toBe(true);
			expect(await p.comment('erik', 1, 'Sent')).toMatchObject({ result: 'accepted' });
			expect(await p.reportRows('erik')).toEqual([{ ...before[0], note: 'Sent' }]);
			expect([await p.score(1), await p.conflict()]).toEqual([8, null]);
		});

		it('needs a report from the same phone at the station, and creates none', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			expect(await p.comment('erik', 1, 'Hej')).toMatchObject({ result: 'rejected', reason: expect.stringMatching(/ingen rapport/) });
			expect(await p.reportRows('erik')).toEqual([]);
			expect((await p.reportRows('anna'))[0].note).toBeNull();
		});

		it('there is one per report, also with several items, whichever of them it is sent with', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8, undefined, n === 1 ? 'Med poängen' : undefined);
			for (const n of [1, 2]) await p.report('erik', n, 5);
			const notes = async () => (await p.reportRows('anna')).map((r) => r.note);
			expect(await notes()).toEqual(['Med poängen', null]);
			await p.comment('anna', 2, 'Ändrad');
			expect(await notes()).toEqual([null, 'Ändrad']);
			// An item the phone has not reported: still the comment on its report there.
			await p.comment('anna', 4, 'Igen');
			expect(await notes()).toEqual(['Igen', null]);
			expect((await p.conflict())!.reports.find((r) => r.name === 'anna')!.note).toBe('Igen');
			await p.comment('anna', 2, null);
			expect(await notes()).toEqual([null, null]);
		});

		it('sent with an unchanged score it is saved, without a new version of the report', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			const { seen } = (await p.conflict())!;
			expect(await p.report('anna', 1, 8, undefined, 'Säker')).toMatchObject({ result: 'duplicate' });
			expect(await p.conflict()).toMatchObject({ seen });
			expect((await p.reportRows('anna'))[0]).toMatchObject({ note: 'Säker', rev: 1 });
			// A changed score without a comment keeps it.
			await p.report('anna', 1, 9);
			expect((await p.reportRows('anna'))[0]).toMatchObject({ note: 'Säker', rev: 2 });
		});

		it('does not follow along when the patrol is reported again after a withdrawal', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8);
			await p.comment('anna', 1, 'Om den förra');
			for (const n of [1, 2]) await p.withdraw('anna', n);
			// The other item first: the comment is on a row that is still withdrawn then.
			await p.report('anna', 2, 6);
			expect((await p.reportRows('anna')).map((r) => r.note)).toEqual([null, null]);
			await p.report('anna', 1, 6, undefined, 'Om den nya');
			expect((await p.reportRows('anna')).map((r) => r.note)).toEqual(['Om den nya', null]);
		});
	});

	describe('"Gäller nu"', () => {
		const now = async (p: Awaited<ReturnType<typeof newPatrol>>) =>
			Object.fromEntries((await p.conflict())!.reports.map((r) => [r.name, r.countsNow || (r.counts.includes(true) ? r.counts : false)]));

		it('is on the report the score comes from, and moves when that one is withdrawn', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5);
			await p.report('cia', 1, 5);
			expect(await now(p)).toEqual({ anna: true, erik: false, cia: false });
			await p.report('erik', 1, 6);
			await p.withdraw('anna', 1);
			expect(await now(p)).toEqual({ anna: false, erik: true, cia: false });
		});

		it('is on no report when HQ typed the score, or when the chosen one is withdrawn', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.correct(1, 5);
			await p.report('erik', 1, 6);
			await p.report('cia', 1, 5);
			expect(await now(p)).toEqual({ anna: false, erik: false, cia: false });

			const q = await newPatrol();
			await q.report('anna', 1, 8);
			await q.report('erik', 1, 5);
			await q.choose('erik');
			await q.withdraw('erik', 1);
			expect(await now(q)).toEqual({ anna: false, erik: false });
		});

		it('is per item when the scores come from different reports', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			for (const n of [1, 2]) await p.report('erik', n, 5);
			expect(await now(p)).toEqual({ anna: [true, false], erik: [false, true] });
			await p.correct(2, 7);
			expect(await now(p)).toEqual({ anna: [true, false], erik: false });
		});

		it('is per item when HQ typed one of the scores, and that score is shown apart from the reports', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8);
			await p.correct(2, 3);
			await p.report('erik', 1, 5);
			await p.report('erik', 2, 3); // the same as HQ's, but not where the score comes from
			expect(await now(p)).toEqual({ anna: [true, false], erik: false });
			expect((await p.conflict())!.items.map((i) => [i.score?.points, i.apart, i.byHq])).toEqual([
				[8, false, false],
				[3, true, true]
			]);
		});
	});

	describe("the score's copy of the comment", () => {
		it('follows a change and a clearing, without a new version, and is not left by another phone', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8, undefined, 'Första');
			await p.report('erik', 1, 5);
			const { version, updatedAt } = await p.row(1);
			const { seen } = (await p.conflict())!;
			await p.comment('erik', 1, 'Eriks ord');
			expect((await p.row(1)).note).toBe('Första');
			await p.comment('anna', 1, 'Andra');
			expect((await p.row(1)).note).toBe('Andra');
			await p.comment('anna', 1, null);
			expect(await p.row(1)).toMatchObject({ note: null, version, updatedAt });
			expect((await p.conflict())!.seen).toBe(seen);

			await p.comment('anna', 1, 'Annas ord');
			await p.comment('erik', 1, null);
			await p.withdraw('anna', 1);
			expect(await p.row(1)).toMatchObject({ points: 5, note: null });
		});
	});

	describe("a phone's own conflicts", () => {
		it('have both reports with the time they were made, but nobody else’s comment', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8, `2026-05-15T10:0${n}:00Z`);
			await p.report('erik', 1, 5, '2026-05-15T09:30:00Z');
			await p.comment('anna', 1, 'Annas ord');
			await p.comment('erik', 1, 'Eriks ord');
			const value = (item: number, points: number) => ({ itemId: items[item - 1], points, stylePoints: 0 });
			expect(await p.packed('anna')).toEqual([
				{
					patrolId: p.id,
					stationId,
					own: { at: '2026-05-15T10:01:00.000Z', note: 'Annas ord', values: [value(1, 8), value(2, 8)] },
					others: [{ by: 'erik', at: '2026-05-15T09:30:00.000Z', values: [value(1, 5)] }]
				}
			]);
			const erik = await p.packed('erik');
			expect(erik[0].others).toEqual([{ by: 'anna', at: '2026-05-15T10:01:00.000Z', values: [value(1, 8), value(2, 8)] }]);
			expect(JSON.stringify(erik)).not.toContain('Annas ord');
			expect(JSON.stringify(erik)).not.toContain(phone.anna);
		});

		it('are not for a phone without a report in them, but for a third one that agrees', async () => {
			const p = await newPatrol();
			for (const n of [1, 2]) await p.report('anna', n, 8);
			await p.report('erik', 1, 5);
			expect(await p.packed('cia')).toEqual([]);
			await p.report('cia', 2, 8); // an item nobody disagrees about
			expect(await p.packed('cia')).toEqual([]);
			await p.report('cia', 1, 8);
			expect((await p.packed('cia'))[0].others.map((o) => o.by).sort()).toEqual(['anna', 'erik']);
		});

		it('end with a withdrawal or a decision; the own report is told apart from the score', async () => {
			const p = await newPatrol();
			await p.report('anna', 1, 8);
			await p.report('erik', 1, 5, '2026-05-15T09:30:00Z');
			await p.choose('anna');
			expect([await p.packed('anna'), await p.packed('erik')]).toEqual([[], []]);
			expect((await reportsOfPhone(phone.erik, [stationId])).mine.get(`${p.id}|${items[0]}`)).toEqual({
				points: 5,
				stylePoints: 0,
				raw: { value: 5, style: null },
				at: '2026-05-15T09:30:00.000Z'
			});

			const q = await newPatrol();
			for (const who of ['anna', 'erik', 'cia'] as const) await q.report(who, 1, who === 'anna' ? 8 : 5);
			await q.withdraw('erik', 1);
			expect([(await q.packed('erik')).length, (await q.packed('anna')).length, (await q.packed('cia')).length]).toEqual([0, 1, 1]);
			await q.withdraw('cia', 1);
			expect(await q.packed('anna')).toEqual([]);
		});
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
		// Like the start & finish desk / HQ edits.
		const deskUpdate = (patrolId: string) =>
			inCompetition(withoutAccount(compId), async (c) => {
				await lockPatrols(c, [patrolId]);
				await c.tx.update(schema.patrolWithRemoved).set({ paid: true }).where(eq(schema.patrolWithRemoved.id, patrolId));
				recordChange(c, 'patrol', patrolId);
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
		const events = await db
			.select({ s: schema.statusEvent.status })
			.from(schema.statusEvent)
			.where(eq(schema.statusEvent.patrolId, p.id))
			.orderBy(schema.statusEvent.at);
		expect(events.map((e) => e.s).slice(-2)).toEqual(['finished', 'active']);
	});
});
