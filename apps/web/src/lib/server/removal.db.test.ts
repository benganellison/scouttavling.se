/**
 * Integration test against the dev/CI database: removing, restoring and permanently deleting patrols and
 * members (patrols.ts), and what happens when two things arrive at once. That a removed patrol is in none
 * of the pages is tested in removedEverywhere.db.test.ts. All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldCompetition } from './inCompetition.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('removing and restoring (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const p = await import('./patrols.ts');
	const { registerPatrol, updateRegistration, patrolByManageToken } = await import('./registration.ts');
	const reports = await import('./reports.ts');
	const { listConflicts, openDecisions } = reports;
	const { submitReport, decideConflict, correctScore } = await import('./testing/reports.ts');
	const { anonymiseCompetition, personalDataLeft } = await import('./anonymise.ts');
	const { savePatrol } = await import('../../routes/admin/[slug]/patrols/patrolForm.server.ts');
	const { getResults } = await import('./results.ts');
	const { and, asc, eq, inArray, sql } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');

	const run = randomBytes(4).toString('hex');
	const comps: string[] = [];
	let user: string;
	let comp: typeof schema.competition.$inferSelect;
	let trackId: string, stationId: string, itemId: string, anna: string, erik: string;

	const organiser = () => ({ via: 'organiser' as const, userId: user });
	const link = { via: 'manage_link' as const, userId: null };
	const importing = () => ({ via: 'import' as const, userId: user });
	const owner = () => ({ kind: 'user' as const, userId: user });

	beforeAll(async () => {
		[{ id: user }] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-rm-${run}`, name: 'Ägare Påhittad' })
			.returning();
	});
	beforeEach(async () => {
		[comp] = await db
			.insert(schema.competition)
			.values({
				slug: `removal-${run}-${comps.length}`,
				name: 'Borttagningstest',
				startDate: '2099-05-15',
				endDate: '2099-05-15',
				status: 'live',
				registrationOpen: true,
				patrolCodeKey: 'k'
			})
			.returning();
		comps.push(comp.id);
		[{ id: trackId }] = await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 }).returning();
		[{ id: stationId }] = await db.insert(schema.station).values({ competitionId: comp.id, sort: 1, name: 'Knopar' }).returning();
		[{ id: itemId }] = await db
			.insert(schema.scoreItem)
			.values({ stationId, sort: 1, name: 'Knopar', mode: 'RANGE', min: 0, max: 20, styleEnabled: false })
			.returning();
		const [invite] = await db
			.insert(schema.invite)
			.values({ competitionId: comp.id, stationId, role: 'station_volunteer', secretHash: `${run}-${comps.length}` })
			.returning();
		const phones = await db
			.insert(schema.device)
			.values(
				['Anna', 'Erik'].map((displayName) => ({
					competitionId: comp.id,
					inviteId: invite.id,
					role: 'station_volunteer' as const,
					stationIds: [stationId],
					displayName,
					publicJwk: { kty: 'EC' }
				}))
			)
			.returning();
		[anna, erik] = phones.map((d) => d.id);
	});
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
		if (user) await db.delete(schema.appUser).where(eq(schema.appUser.id, user));
	});

	const scout = (firstName: string, isLeader = false, troopText = '') => ({ firstName, lastName: 'Påhittad', isLeader, troopText });
	const create = (values: Partial<Parameters<typeof p.createPatrol>[1]> = {}) =>
		inCompetition(withoutAccount(comp.id), (c) => p.createPatrol(c, { name: 'Ekorrarna', trackId, ...values }, organiser()), { lock: 'edit' });
	const update = (id: string, values: Parameters<typeof p.updatePatrol>[2], by: Parameters<typeof p.updatePatrol>[3] = organiser()) =>
		inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, values, by));
	const remove = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.removePatrol(c, id, organiser()));
	const restore = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.restorePatrol(c, id), { lock: 'edit' });
	const restoreMember = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.restoreMember(c, id));
	const deleteForever = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.deletePatrolForever(c, id, owner()), { lock: 'edit' });
	const deleteMemberForever = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.deleteMemberForever(c, id, owner()));
	const rowOf = async (id: string) => (await db.select().from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, id)))[0];
	const present = async () =>
		(await db.select({ n: schema.patrol.number }).from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id))).map((r) => r.n).sort();
	const membersOf = async (id: string) =>
		(await db.select().from(schema.member).where(eq(schema.member.patrolId, id)).orderBy(asc(schema.member.firstName))).map((m) => m.firstName);
	const allMembers = (id: string) =>
		db.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, id)).orderBy(asc(schema.memberWithRemoved.firstName));
	const memberId = async (id: string, firstName: string) => (await allMembers(id)).find((m) => m.firstName === firstName)!.id;
	const report = (patrolId: string, deviceId: string, value: number) =>
		submitReport({ competitionId: comp.id, patrolId, itemId, deviceId, raw: { value, style: null }, note: `Kommentar ${value}` });
	const totals = async () => (await getResults(comp)).tracks.flatMap((t) => t.rows.map((r) => [r.number, r.place, r.total]));
	const notices = async () =>
		(
			await db
				.select()
				.from(schema.changeLog)
				.where(and(eq(schema.changeLog.competitionId, comp.id), eq(schema.changeLog.kind, 'patrol')))
		).length;
	const audit = () => db.select().from(schema.auditLog).where(eq(schema.auditLog.competitionId, comp.id));
	const pause = (ms = 250) => new Promise((r) => setTimeout(r, ms));
	/** Runs `second` while `first` has done its work but not committed. Says whether `second` had to wait. */
	async function during<A, B>(first: (c: HeldCompetition<'edit'>) => Promise<A>, second: () => Promise<B>): Promise<{ first: A; second: B; waited: boolean }> {
		let done = false;
		let running!: Promise<B>;
		let waited = false;
		const a = await inCompetition(
			withoutAccount(comp.id),
			async (c) => {
				const r = await first(c);
				running = second().finally(() => (done = true));
				running.catch(() => {});
				await pause();
				waited = !done;
				return r;
			},
			{ lock: 'edit' }
		);
		return { first: a, second: await running, waited };
	}

	describe('a patrol', () => {
		it('comes back as it was, with members, contact, payment, status, scores and an open conflict', async () => {
			const { id } = await create({ contactIsLeader: true, contactPhone: '070-1', paid: true, members: [scout('Alva', true), scout('Bo')] });
			const { id: other } = await create({ name: 'Vargarna' });
			await report(id, anna, 12);
			await report(id, erik, 15);
			await report(other, anna, 5);
			const before = { row: await rowOf(id), members: await allMembers(id), totals: await totals(), conflicts: await listConflicts(comp.id) };
			expect(before.conflicts).toHaveLength(1);

			const told = await notices();
			expect(await remove(id)).toBe('removed');
			expect(await notices()).toBe(told + 1);
			expect(await rowOf(id)).toMatchObject({ removedAt: expect.any(Date), removedBy: user, removedVia: 'organiser', status: 'active' });
			expect([await present(), await membersOf(id), await totals()]).toEqual([[102], [], [[102, 1, 5]]]);
			expect([await listConflicts(comp.id), await openDecisions(comp.id)]).toEqual([[], { due: [], waiting: 0, nextCheckAt: null }]);

			expect(await restore(id)).toEqual({ result: 'restored', overFull: false });
			expect(await notices()).toBe(told + 2);
			expect({ row: await rowOf(id), members: await allMembers(id), totals: await totals(), conflicts: await listConflicts(comp.id) }).toEqual(before);
		});

		it('is removed and restored once, however many times it is asked for', async () => {
			const { id } = await create();
			expect(await restore(id)).toEqual({ result: 'already', overFull: false });
			await remove(id);
			const { removedAt } = await rowOf(id);
			expect(await remove(id)).toBe('already');
			expect((await rowOf(id)).removedAt).toEqual(removedAt);
			const told = await notices();
			await restore(id);
			expect(await restore(id)).toEqual({ result: 'already', overFull: false });
			expect(await notices()).toBe(told + 1);
		});

		it('of another competition is neither removed, restored nor deleted', async () => {
			const { id } = await create();
			const wrong = randomUUID();
			await db.insert(schema.competition).values({ ...comp, id: wrong, slug: `${comp.slug}-annan` });
			comps.push(wrong);
			expect(await inCompetition(withoutAccount(wrong), (c) => p.removePatrol(c, id, organiser()))).toBe('gone');
			await remove(id);
			expect(await inCompetition(withoutAccount(wrong), (c) => p.restorePatrol(c, id), { lock: 'edit' })).toEqual({ result: 'gone', overFull: false });
			expect(await inCompetition(withoutAccount(wrong), (c) => p.deletePatrolForever(c, id, owner()), { lock: 'edit' })).toBe('gone');
			expect((await rowOf(id)).removedAt).not.toBeNull();
		});

		it('can’t be saved while it is removed', async () => {
			const { id } = await create({ members: [scout('Alva', true)] });
			await remove(id);
			expect(await update(id, { name: 'Ändrad', members: [] })).toBe(false);
			const data = { contactIsLeader: true, contactName: '', contactPhone: '070-2', contactEmail: '', members: [scout('Alva', true)] };
			expect(await updateRegistration(comp.id, id, data)).toEqual({ ok: false, reason: 'removed' });
			expect(await rowOf(id)).toMatchObject({ name: 'Ekorrarna', contactPhone: null });
			expect((await allMembers(id)).map((m) => m.removedAt)).toEqual([null]);
		});

		it('takes no spot, and restoring it into a full competition says so but goes on', async () => {
			await db.update(schema.competition).set({ maxPatrols: 1 }).where(eq(schema.competition.id, comp.id));
			const { id } = await create();
			const registration = {
				patrolName: 'Vargarna',
				troop: '',
				trackId,
				members: [scout('Bo', true)],
				contactIsLeader: true,
				contactName: '',
				contactPhone: '070-1',
				contactEmail: 'bo@example.org'
			};
			expect(await registerPatrol(comp.id, registration)).toEqual({ ok: false, reason: 'full' });
			await remove(id);
			expect(await p.spotCount(comp.id)).toBe(0);
			expect(await registerPatrol(comp.id, registration)).toMatchObject({ ok: true, number: 102 });
			expect(await restore(id)).toEqual({ result: 'restored', overFull: true });
			expect(await present()).toEqual([101, 102]);
		});

		it('that has withdrawn takes no spot when it is restored', async () => {
			await db.update(schema.competition).set({ maxPatrols: 1 }).where(eq(schema.competition.id, comp.id));
			await create();
			const { id } = await create({ status: 'resigned' });
			await remove(id);
			expect(await restore(id)).toEqual({ result: 'restored', overFull: false });
		});

		it('keeps its links: they are known, and say that it is removed', async () => {
			const made = await registerPatrol(comp.id, {
				patrolName: 'Vargarna',
				troop: '',
				trackId,
				members: [scout('Bo', true)],
				contactIsLeader: true,
				contactName: '',
				contactPhone: '070-1',
				contactEmail: 'bo@example.org'
			});
			if (!made.ok) throw new Error('not registered');
			const { patrol } = (await patrolByManageToken(made.manageToken))!;
			expect(patrol).toMatchObject({ removedAt: null, contactName: 'Bo Påhittad' });
			await remove(patrol.id);
			expect((await patrolByManageToken(made.manageToken))!.patrol).toMatchObject({ id: patrol.id, removedAt: expect.any(Date) });
		});
	});

	describe('patrol numbers', () => {
		it('of a removed and of a permanently deleted patrol go to nobody else', async () => {
			const { id } = await create({ number: 250 });
			await remove(id);
			expect((await create()).number).toBe(251);
			await expect(create({ number: 250 })).rejects.toBeInstanceOf(p.PatrolNumberTaken);
			expect(await deleteForever(id)).toBe('deleted');
			const { id: last } = await create({ number: 300 });
			await remove(last);
			await deleteForever(last);
			expect(await p.nextPatrolNumber(comp.id)).toBe(301);
			for (const number of [250, 300]) await expect(create({ number })).rejects.toBeInstanceOf(p.PatrolNumberTaken);
			const { id: edited } = await create();
			await expect(update(edited, { number: 250 })).rejects.toBeInstanceOf(p.PatrolNumberTaken);
			expect(await update(edited, { number: 301, name: 'Samma nummer' })).toBe(true);
		});

		it('are all different when many register while the last one is removed and deleted', async () => {
			for (let round = 0; round < 3; round++) {
				const { id, number } = await create();
				const made = await Promise.all([
					...Array.from({ length: 8 }, () => create()),
					remove(id).then(() => deleteForever(id)),
					...Array.from({ length: 8 }, () => create())
				]);
				const numbers = made.flatMap((m) => (typeof m === 'string' ? [] : [m.number]));
				expect(numbers).toHaveLength(16);
				expect(new Set([...numbers, number]).size).toBe(17);
			}
		}, 20_000);

		it('an edit that waits for a deletion to finish does not get the number', async () => {
			const { id } = await create({ number: 7 });
			const { id: other } = await create({ number: 8 });
			await remove(id);
			await expect(
				during(
					(c) => p.deletePatrolForever(c, id, owner()),
					() => update(other, { number: 7 })
				)
			).rejects.toBeInstanceOf(p.PatrolNumberTaken);
			expect((await rowOf(other)).number).toBe(8);
		});
	});

	describe('a member', () => {
		it('who is left out is removed, by each way in, and can be restored as a member without the role', async () => {
			for (const by of [organiser(), link, importing()]) {
				const { id } = await create({ members: [scout('Alva', true, 'Testkåren'), scout('Bo')] });
				const alva = await memberId(id, 'Alva');
				await update(id, { members: [scout('Bo', true)] }, by);
				expect(await membersOf(id)).toEqual(['Bo']);
				expect((await allMembers(id))[0]).toMatchObject({ id: alva, isLeader: false, removedAt: expect.any(Date), removedBy: by.userId, removedVia: by.via });
				expect(await restoreMember(alva)).toBe('restored');
				expect((await allMembers(id)).map((m) => [m.firstName, m.troopText, m.isLeader, m.removedAt, m.removedBy, m.removedVia])).toEqual([
					['Alva', 'Testkåren', false, null, null, null],
					['Bo', '', true, null, null, null]
				]);
				expect(await restoreMember(alva)).toBe('already');
			}
		});

		it('with a new name is the same member: nobody is removed', async () => {
			const { id } = await create({ members: [scout('Alva', true), scout('Bo')] });
			await update(id, { members: [{ id: await memberId(id, 'Alva'), ...scout('Alba', true) }, scout('Bo')] });
			expect((await allMembers(id)).map((m) => [m.firstName, m.removedAt])).toEqual([
				['Alba', null],
				['Bo', null]
			]);
		});

		it('who is added again is the one that was removed, and not one more', async () => {
			const { id } = await create({ members: [scout('Alva', true, 'Testkåren'), scout('Bo')] });
			const alva = await memberId(id, 'Alva');
			await update(id, { members: [scout('Bo', true)] });
			// The manage link says nothing about kår.
			await update(id, { members: [scout('Bo', true), { firstName: 'alva', lastName: 'Påhittad' }] }, link);
			expect((await allMembers(id)).map((m) => [m.id === alva, m.troopText, m.isLeader, m.removedAt])).toEqual([
				[true, 'Testkåren', false, null],
				[false, '', true, null]
			]);
			// From a form that was open meanwhile: by id, also under a new name and as patrol leader.
			await update(id, { members: [scout('Bo', true)] });
			await update(id, { members: [scout('Bo'), { id: alva, ...scout('Alba', true) }] });
			expect((await allMembers(id)).map((m) => [m.id === alva, m.firstName, m.isLeader, m.removedAt])).toEqual([
				[true, 'Alba', true, null],
				[false, 'Bo', false, null]
			]);
		});

		it('is a new one when another kår is said, or when two removed ones have the name', async () => {
			const { id } = await create({ members: [scout('Alva', true, 'Testkåren'), scout('Bo'), scout('Bo')] });
			await update(id, { members: [scout('Cleo', true)] });
			await update(id, { members: [scout('Cleo', true), scout('Alva', false, 'Annan kår'), scout('Bo')] });
			expect(await allMembers(id)).toHaveLength(6);
			expect(await membersOf(id)).toEqual(['Alva', 'Bo', 'Cleo']);
		});

		it('removed before the patrol stays removed when the patrol is restored', async () => {
			const { id } = await create({ members: [scout('Alva', true), scout('Bo')] });
			const bo = await memberId(id, 'Bo');
			await update(id, { members: [scout('Alva', true)] });
			await remove(id);
			expect(await restoreMember(bo)).toBe('gone'); // the patrol comes first
			await restore(id);
			expect(await membersOf(id)).toEqual(['Alva']);
			expect(await restoreMember(bo)).toBe('restored');
		});

		it('is not restored into a patrol with 12', async () => {
			const many = Array.from({ length: 12 }, (_, i) => scout(`Scout ${i}`));
			const { id } = await create({ members: [scout('Alva'), ...many.slice(1)] });
			const alva = await memberId(id, 'Alva');
			await update(id, { members: many });
			expect(await restoreMember(alva)).toBe('full');
			await update(id, { members: many.slice(1) });
			expect(await restoreMember(alva)).toBe('restored');
		});
	});

	describe('a list of what is removed', () => {
		it('says what, when, by whom and which way, and nothing that is present', async () => {
			const { id } = await create({ members: [scout('Alva', true), scout('Bo')] });
			const { id: left } = await create({ name: 'Kvar', members: [scout('Cleo', true), scout('Dan')] });
			await report(id, anna, 12);
			await update(id, { members: [scout('Alva', true)] }, link);
			await update(left, { members: [scout('Cleo', true)] }, link);
			await remove(id);
			const list = await p.removedIn(comp.id);
			expect(list.patrols).toMatchObject([
				{ id, number: 101, name: 'Ekorrarna', removedBy: 'Ägare Påhittad', removedVia: 'organiser', removedAt: expect.any(Date), scores: 1, reports: 1 }
			]);
			expect(list.patrols[0].members.map((m) => [m.firstName, m.isLeader, m.removedAt !== null])).toEqual([
				['Alva', true, false],
				['Bo', false, true]
			]);
			expect(list.members).toMatchObject([
				{ firstName: 'Dan', patrolId: left, patrolNumber: 102, patrolName: 'Kvar', removedBy: null, removedVia: 'manage_link' }
			]);
			expect(list.members).toHaveLength(1);
		});
	});

	describe('reports for a removed patrol', () => {
		it('are kept, don’t count, and count after a restore', async () => {
			const { id } = await create();
			await remove(id);
			expect(await report(id, anna, 12)).toMatchObject({ result: 'accepted' });
			expect(await report(id, erik, 15)).toMatchObject({ result: 'conflict' });
			expect([await totals(), await listConflicts(comp.id)]).toEqual([[], []]);
			await restore(id);
			expect(await totals()).toEqual([[101, 1, 12]]);
			expect(await listConflicts(comp.id)).toHaveLength(1);
		});

		it('competition management can’t decide or correct anything about it', async () => {
			const { id } = await create();
			await report(id, anna, 12);
			await report(id, erik, 15);
			const [c] = await listConflicts(comp.id);
			await remove(id);
			const hq = { kind: 'hq' as const, userId: user };
			expect(await decideConflict(comp.id, c.id, { use: 'report', deviceId: erik }, c.seen, hq)).toMatchObject({ ok: false, code: 'gone' });
			expect(await correctScore({ competitionId: comp.id, patrolId: id, itemId, raw: { value: 3, style: null }, baseVersion: 1, by: hq })).toMatchObject({
				result: 'rejected',
				code: 'gone'
			});
		});
	});

	describe('permanent deletion', () => {
		const command = (patrolId: string) =>
			db
				.insert(schema.command)
				.values({
					id: randomUUID(),
					competitionId: comp.id,
					deviceId: anna,
					type: 'SetNote',
					payload: { type: 'SetNote', payload: { patrolId, itemId, note: 'Alva grät' } },
					result: 'accepted',
					resultDetail: { version: 1 }
				})
				.returning();

		it('of a patrol leaves nothing about it but its number, also not what phones sent', async () => {
			const { id } = await create({ contactName: 'Kim Testsson', members: [scout('Alva', true), scout('Bo')] });
			const { id: other } = await create();
			await report(id, anna, 12);
			await report(id, erik, 15);
			const [[mine], [theirs]] = [await command(id), await command(other)];
			expect(await deleteForever(id)).toBe('present');
			await remove(id);
			expect(await deleteForever(id)).toBe('deleted');
			expect(await deleteForever(id)).toBe('gone');
			expect([await rowOf(id), await allMembers(id)]).toEqual([undefined, []]);
			for (const t of [schema.score, schema.report, schema.conflict, schema.statusEvent])
				expect(await db.select().from(t).where(eq(t.patrolId, id))).toEqual([]);
			const commands = await db.select().from(schema.command).where(eq(schema.command.competitionId, comp.id));
			expect(commands.find((c) => c.id === mine.id)).toMatchObject({ payload: {}, resultDetail: null });
			expect(commands.find((c) => c.id === theirs.id)).toEqual(theirs);
			expect(await restore(id)).toEqual({ result: 'gone', overFull: false });
			const log = await audit();
			expect(log).toMatchObject([
				{
					action: 'patrol.delete_permanently',
					actorUserId: user,
					targetType: 'competition',
					targetId: comp.id,
					details: { patrolId: id, members: 2, scores: 1, reports: 2 }
				}
			]);
			expect(JSON.stringify(log)).not.toMatch(/Ekorrarna|Alva|Kim/);
		});

		it('of a member, removed by itself or with its patrol, but never of one that is present', async () => {
			const { id } = await create({ members: [scout('Alva', true), scout('Bo'), scout('Cleo')] });
			const [alva, bo, cleo] = (await allMembers(id)).map((m) => m.id);
			await update(id, { members: [scout('Alva', true), scout('Cleo')] });
			expect(await deleteMemberForever(cleo)).toBe('present');
			expect(await deleteMemberForever(bo)).toBe('deleted');
			expect(await deleteMemberForever(bo)).toBe('gone');
			await remove(id);
			expect(await deleteMemberForever(alva)).toBe('deleted');
			await restore(id);
			expect((await allMembers(id)).map((m) => m.id)).toEqual([cleo]);
			const log = await audit();
			expect(log.map((r) => [r.action, r.details])).toEqual([
				['patrol.delete_member_permanently', { patrolId: id, memberId: bo }],
				['patrol.delete_member_permanently', { patrolId: id, memberId: alva }]
			]);
		});
	});

	describe('at the same time', () => {
		it('two restores: one does it, the other finds it done', async () => {
			const { id } = await create();
			await remove(id);
			const r = await during(
				(c) => p.restorePatrol(c, id),
				() => restore(id)
			);
			expect(r).toEqual({ first: { result: 'restored', overFull: false }, second: { result: 'already', overFull: false }, waited: true });
			const many = await remove(id).then(() => Promise.all(Array.from({ length: 6 }, () => restore(id))));
			expect(many.map((m) => m.result).sort()).toEqual(['already', 'already', 'already', 'already', 'already', 'restored']);
		});

		it('two removals: the first one’s mark stands', async () => {
			const { id } = await create();
			const r = await during(
				(c) => p.removePatrol(c, id, organiser()),
				() => inCompetition(withoutAccount(comp.id), (c) => p.removePatrol(c, id, link))
			);
			expect(r).toEqual({ first: 'removed', second: 'already', waited: true });
			expect((await rowOf(id)).removedVia).toBe('organiser');
		});

		it('two restores of the same member, or of two for the last place', async () => {
			const names = Array.from({ length: 13 }, (_, i) => scout(`Scout ${String(i).padStart(2, '0')}`));
			const { id } = await create({ members: names });
			const [a, b] = (await allMembers(id)).map((m) => m.id);
			await update(id, { members: names.slice(2) });
			expect((await Promise.all([restoreMember(a), restoreMember(a)])).sort()).toEqual(['already', 'restored']);
			await update(id, { members: names.slice(2) });
			expect((await Promise.all([restoreMember(a), restoreMember(b)])).sort()).toEqual(['full', 'restored']);
			expect(await membersOf(id)).toHaveLength(12);
		});

		it('members of several patrols are restored together, by two who list them in different order', async () => {
			const members: string[] = [];
			for (let i = 0; i < 6; i++) {
				const { id } = await create({ members: [scout('Alva', true), scout('Bo')] });
				await update(id, { members: [scout('Alva', true)] });
				members.push(await memberId(id, 'Bo'));
			}
			const restoreAll = (ids: string[]) => inCompetition(withoutAccount(comp.id), (c) => p.restoreMembers(c, ids));
			const [one, two] = await Promise.all([restoreAll(members), restoreAll(members.toReversed())]);
			expect([one.map((r) => r.id), two.map((r) => r.id)]).toEqual([members, members.toReversed()]);
			expect([one, two].map((all) => new Set(all.map((r) => r.result)).size)).toEqual([1, 1]);
			expect([one[0].result, two[0].result].sort()).toEqual(['already', 'restored']);
		});

		it('a report that arrives during a removal is kept with the removed patrol', async () => {
			const { id } = await create();
			const r = await during(
				(c) => p.removePatrol(c, id, organiser()),
				() => report(id, anna, 12)
			);
			expect(r).toMatchObject({ first: 'removed', second: { result: 'accepted' }, waited: true });
			expect(await totals()).toEqual([]);
			await restore(id);
			expect(await totals()).toEqual([[101, 1, 12]]);
		});

		it('a removal that arrives during a report waits, and the report is kept', async () => {
			const { id } = await create();
			const r = await during(
				(c) => reports.submitReport(c, { patrolId: id, itemId, deviceId: anna, raw: { value: 12, style: null } }),
				() => remove(id)
			);
			expect(r).toMatchObject({ second: 'removed', waited: true });
			expect((await p.removedIn(comp.id)).patrols).toMatchObject([{ scores: 1 }]);
		});

		it('a report during permanent deletion is refused', async () => {
			const { id } = await create();
			await remove(id);
			const r = await during(
				(c) => p.deletePatrolForever(c, id, owner()),
				() => report(id, anna, 12)
			);
			expect(r).toMatchObject({ first: 'deleted', second: { result: 'rejected' }, waited: true });
		});

		it('a form or manage link saved during a removal changes nothing', async () => {
			const { id } = await create({ members: [scout('Alva', true)] });
			const data = { contactIsLeader: true, contactName: '', contactPhone: '070-2', contactEmail: '', members: [scout('Bo', true)] };
			const byForm = await during(
				(c) => p.removePatrol(c, id, organiser()),
				() => update(id, { name: 'Ändrad' })
			);
			expect(byForm).toEqual({ first: 'removed', second: false, waited: true });
			await restore(id);
			const byLink = await during(
				(c) => p.removePatrol(c, id, organiser()),
				() => updateRegistration(comp.id, id, data)
			);
			expect(byLink).toEqual({ first: 'removed', second: { ok: false, reason: 'removed' }, waited: true });
			expect(await rowOf(id)).toMatchObject({ name: 'Ekorrarna', contactPhone: null });
		});

		it('a member can’t be restored into a patrol that is being removed', async () => {
			const { id } = await create({ members: [scout('Alva', true), scout('Bo')] });
			const bo = await memberId(id, 'Bo');
			await update(id, { members: [scout('Alva', true)] });
			const r = await during(
				(c) => p.removePatrol(c, id, organiser()),
				() => restoreMember(bo)
			);
			expect(r).toEqual({ first: 'removed', second: 'gone', waited: true });
		});

		it('two restores for the last spot both go through, and the second is told that it is full', async () => {
			await db.update(schema.competition).set({ maxPatrols: 1 }).where(eq(schema.competition.id, comp.id));
			const [a, b] = [await create(), await create()];
			await remove(a.id);
			await remove(b.id);
			const both = await Promise.all([restore(a.id), restore(b.id)]);
			expect(both.map((r) => [r.result, r.overFull]).sort()).toEqual([
				['restored', false],
				['restored', true]
			]);
		});

		it('personal-data removal wins over a restore, a removal and a deletion that wait for it', async () => {
			const { id } = await create({ contactName: 'Kim Testsson', members: [scout('Alva', true), scout('Bo')] });
			const { id: left } = await create({ name: 'Kvar' });
			const bo = await memberId(id, 'Bo');
			await update(id, { members: [scout('Alva', true)] });
			await remove(id);
			await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, comp.id));
			// The competition row locked, as anonymiseCompetition does first: everybody else is then queued behind it.
			let waiting: Promise<unknown[]> = Promise.resolve([]);
			await db.transaction(async (tx) => {
				await tx.select().from(schema.competition).where(eq(schema.competition.id, comp.id)).for('update');
				waiting = Promise.allSettled([restore(id), restoreMember(bo), remove(left), deleteForever(id)]);
				await pause();
				await tx.update(schema.competition).set({ anonymisedAt: new Date() }).where(eq(schema.competition.id, comp.id));
			});
			expect(await waiting).toMatchObject(Array(4).fill({ status: 'rejected', reason: { status: 409 } }));
			expect((await rowOf(left)).removedAt).toBeNull();
		});

		it('removals, restores and personal-data removal at once never deadlock, and leave no member', async () => {
			const ids: string[] = [];
			for (let i = 0; i < 8; i++) ids.push((await create({ contactName: 'Kim Testsson', members: [scout('Alva', true), scout('Bo')] })).id);
			for (const id of ids.slice(0, 4)) await remove(id);
			await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, comp.id));
			const jobs = [
				...ids.slice(0, 4).map((id) => restore(id)),
				...ids.slice(4).map((id) => remove(id)),
				anonymiseCompetition(withoutAccount(comp.id), owner()),
				...ids.map((id) => remove(id)),
				...ids.map((id) => restore(id))
			];
			// Those that come after it are told that the competition is archived.
			const failed = (await Promise.allSettled(jobs)).flatMap((r) => (r.status === 'rejected' && r.reason.status !== 409 ? [String(r.reason)] : []));
			expect(failed).toEqual([]);
			expect((await Promise.all(ids.map(allMembers))).flat()).toEqual([]);
			expect((await personalDataLeft(comp.id)).patrols).toBe(0);
		});

		it('everything that writes a patrol can race without a deadlock, and what is left fits together', async () => {
			const ids: string[] = [];
			for (let i = 0; i < 8; i++) ids.push((await create({ members: [scout('Alva', true), scout('Bo')] })).id);
			const numbers = new Map(await Promise.all(ids.map(async (id) => [id, (await rowOf(id)).number] as const)));
			/** The organiser's form, which always leaves Alva as the only member. */
			const form = (id: string) => {
				const f = new FormData();
				const fields = { name: 'Ekorrarna', number: String(numbers.get(id)), trackId, status: 'registered', statusWas: 'registered', leader: '0' };
				for (const [k, v] of Object.entries({ ...fields, memberFirst: 'Alva', memberLast: 'Påhittad' })) f.set(k, v);
				return savePatrol(withoutAccount(comp.id), id, f, user);
			};
			const importAll = (restore: boolean) =>
				inCompetition(
					withoutAccount(comp.id),
					(c) =>
						p.savePatrols(
							c,
							ids.slice(2).map((id) => ({ id, restore, values: { troop: 'Testkåren', members: [scout('Alva'), scout('Bo')] } })),
							importing()
						),
					{ lock: 'edit' }
				);
			const jobs: Promise<unknown>[] = [];
			for (let round = 0; round < 3; round++) {
				for (const id of ids) jobs.push(remove(id), report(id, anna, round), restore(id), form(id), report(id, erik, round + 1), create());
				jobs.push(importAll(true), importAll(false), deleteForever(ids[0]), deleteForever(ids[1]));
			}
			// What a caller is told when the patrol is removed or gone is no failure.
			const told = (e: { status?: number }) => e instanceof p.PatrolGone || e.status === 404;
			const codeOf = (e: unknown) => (e as { cause?: { code?: string } }).cause?.code ?? (e as { code?: string }).code ?? String(e);
			const failed = (await Promise.allSettled(jobs)).flatMap((r) => (r.status === 'rejected' && !told(r.reason) ? [codeOf(r.reason)] : []));
			// On a busy machine the last in the queue may give up after lock_timeout (5 s, 55P03): a few, or something holds on to
			// a lock. A deadlock can't hide behind that: Postgres finds it after one second (40P01).
			expect(failed.filter((code) => code !== '55P03')).toEqual([]);
			expect(failed.length).toBeLessThanOrEqual(jobs.length * 0.05);

			await deleteForever(ids[0]);
			const all = await db.select().from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.competitionId, comp.id));
			const retired = (await db.select().from(schema.retiredPatrolNumber).where(eq(schema.retiredPatrolNumber.competitionId, comp.id))).map((r) => r.number);
			const kept = ids.filter((id) => all.some((x) => x.id === id));
			// Each patrol is there with its number, or deleted and its number retired. Never both.
			expect(retired.sort()).toEqual(ids.flatMap((id) => (kept.includes(id) ? [] : [numbers.get(id)!])).sort());
			for (const id of kept) expect((await rowOf(id)).number).toBe(numbers.get(id));
			expect(new Set([...all.map((x) => x.number), ...retired]).size).toBe(all.length + retired.length);
			if (!failed.length) expect(all.length + retired.length).toBe(ids.length + 3 * ids.length);
			for (const id of kept) {
				// Nobody is there twice, and each phone has one report.
				expect((await allMembers(id)).map((m) => m.firstName)).toEqual(['Alva', 'Bo']);
				const reports = await db.select().from(schema.report).where(eq(schema.report.patrolId, id));
				expect(reports.map((r) => r.deviceId).sort()).toEqual([anna, erik].sort());
			}
			for (const id of kept) await restore(id);
			expect(await present()).toEqual(all.map((x) => x.number).sort());
			expect((await totals()).map(([n]) => n)).toEqual(expect.arrayContaining(kept.map((id) => numbers.get(id))));
		}, 90_000);
	});

	it('the database refuses a removed patrol leader, and a mark on something that is not removed', async () => {
		const { id } = await create({ members: [scout('Alva', true)] });
		const broken = (q: Promise<unknown>) => expect(q.catch((e) => Promise.reject((e as { cause: unknown }).cause))).rejects;
		await broken(db.execute(sql`update member set removed_at = now() where patrol_id = ${id}`)).toMatchObject({ constraint_name: 'member_leader_present' });
		await broken(db.execute(sql`update patrol set removed_via = 'import' where id = ${id}`)).toMatchObject({ constraint_name: 'patrol_removed_how' });
	});
});
