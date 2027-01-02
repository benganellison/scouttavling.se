/**
 * Integration test against the dev/CI database: saving a patrol with its contact and members
 * (patrols.ts), and the ways in that go through it. All data is invented and removed afterwards.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('saving a patrol (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { PatrolNumberTaken, createPatrol, savePatrols, updatePatrol } = await import('./patrols.ts');
	const { registerPatrol, updateRegistration } = await import('./registration.ts');
	const { savePatrol } = await import('../../routes/admin/[slug]/patrols/patrolForm.server.ts');
	const { loadPatrols } = await import('./prep.ts');
	const { asc, eq, inArray } = await import('drizzle-orm');
	const { randomBytes } = await import('node:crypto');

	const comps: string[] = [];
	let comp: typeof schema.competition.$inferSelect;
	let trackId: string;

	async function newCompetition(over: Partial<typeof schema.competition.$inferInsert> = {}) {
		const [c] = await db
			.insert(schema.competition)
			.values({
				slug: `patrols-test-${randomBytes(4).toString('hex')}`,
				name: 'Patrulltest',
				startDate: '2099-05-15',
				endDate: '2099-05-15',
				status: 'live',
				registrationOpen: true,
				patrolCodeKey: 'k',
				...over
			})
			.returning();
		comps.push(c.id);
		return c;
	}
	beforeEach(async () => {
		comp = await newCompetition();
		[{ id: trackId }] = await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 }).returning();
	});
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
	});

	const patrolOf = async (id: string) => (await db.select().from(schema.patrol).where(eq(schema.patrol.id, id)))[0];
	const membersOf = (id: string) =>
		db.select().from(schema.member).where(eq(schema.member.patrolId, id)).orderBy(asc(schema.member.firstName), asc(schema.member.troopText));
	const numbers = async () =>
		(await db.select({ n: schema.patrol.number }).from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id))).map((r) => r.n).sort((a, b) => a - b);
	const notices = () =>
		db
			.select({ kind: schema.changeLog.kind, entityId: schema.changeLog.entityId })
			.from(schema.changeLog)
			.where(eq(schema.changeLog.competitionId, comp.id))
			.orderBy(asc(schema.changeLog.seq));
	const leading = (firstName: string, lastName = 'Påhittad') => ({ firstName, lastName, isLeader: true });
	const following = (firstName: string, lastName = 'Påhittad') => ({ firstName, lastName, isLeader: false });
	const by = { via: 'organiser' as const, userId: null };
	const create = (values: Parameters<typeof createPatrol>[1]) => inCompetition(withoutAccount(comp.id), (c) => createPatrol(c, values, by), { lock: 'edit' });
	const update = (id: string, values: Parameters<typeof updatePatrol>[2]) => inCompetition(withoutAccount(comp.id), (c) => updatePatrol(c, id, values, by));
	const scout = (firstName: string, lastName = 'Påhittad', troopText?: string) => ({ firstName, lastName, ...(troopText === undefined ? {} : { troopText }) });
	const registration = (patrolName: string) => ({
		patrolName,
		troop: 'Testkåren',
		trackId,
		members: [{ firstName: 'Alva', lastName: 'Påhittad', isLeader: true }],
		contactIsLeader: false,
		contactName: 'Kim Testsson',
		contactPhone: '070-123 45 67',
		contactEmail: 'kim@example.org'
	});

	describe('a new patrol', () => {
		it('gets 101, then the highest number plus one, also after a typed number or a withdrawn patrol', async () => {
			expect((await create({ name: 'Ettan' })).number).toBe(101);
			expect((await create({ name: 'Egen', number: 250, status: 'resigned' })).number).toBe(250);
			expect((await create({ name: 'Nästa' })).number).toBe(251);
		});

		it('is saved with contact, members, class and payment, and phones are told once', async () => {
			const { id } = await create({
				name: 'Ekorrarna',
				troop: 'Testkåren',
				trackId,
				contactName: 'Kim Testsson',
				contactPhone: '',
				contactEmail: 'Kim@Example.org',
				paid: true,
				status: 'active',
				members: [scout('Alva', 'Påhittad', 'Testkåren'), scout('Bo')]
			});
			expect(await patrolOf(id)).toMatchObject({
				name: 'Ekorrarna',
				troop: 'Testkåren',
				trackId,
				contactName: 'Kim Testsson',
				contactPhone: null,
				contactEmail: 'kim@example.org',
				contactMemberNo: null,
				paid: true,
				paidAt: expect.any(Date),
				status: 'active'
			});
			expect((await membersOf(id)).map((m) => [m.firstName, m.troopText])).toEqual([
				['Alva', 'Testkåren'],
				['Bo', '']
			]);
			expect(await db.select({ s: schema.statusEvent.status }).from(schema.statusEvent).where(eq(schema.statusEvent.patrolId, id))).toEqual([{ s: 'active' }]);
			expect(await notices()).toEqual([{ kind: 'patrol', entityId: id }]);
		});

		it('every one of many made at the same moment gets its own number, whichever way in', async () => {
			const made = await Promise.all(
				Array.from({ length: 12 }, (_, i) => (i % 3 ? registerPatrol(comp.id, registration(`Patrull ${i}`)) : create({ name: `Patrull ${i}` })))
			);
			expect(made.every((m) => 'number' in m)).toBe(true);
			expect(await numbers()).toEqual(Array.from({ length: 12 }, (_, i) => 101 + i));
		});
	});

	const full = {
		name: 'Ekorrarna',
		troop: 'Testkåren',
		contactName: 'Kim Testsson',
		contactPhone: '070-123 45 67',
		contactEmail: 'kim@example.org',
		contactMemberNo: '1234567',
		paid: true,
		members: [scout('Alva', 'Påhittad', 'Testkåren'), scout('Bo', 'Påhittad', 'Annankåren')]
	};

	describe('an update', () => {
		it('leaves everything it does not mention as it is', async () => {
			const { id } = await create({ ...full, trackId });
			const [before, members] = [await patrolOf(id), await membersOf(id)];
			expect(await update(id, { name: 'Ekorrungarna' })).toBe(true);
			expect(await patrolOf(id)).toEqual({ ...before, name: 'Ekorrungarna' });
			expect(await membersOf(id)).toEqual(members);
		});

		it('clears what it mentions as empty', async () => {
			const { id, number } = await create({ ...full, trackId });
			await update(id, { troop: '', trackId: null, contactName: '', contactPhone: '', contactEmail: '', contactMemberNo: '', paid: false, members: [] });
			expect(await patrolOf(id)).toMatchObject({
				number,
				name: 'Ekorrarna',
				troop: '',
				trackId: null,
				contactName: null,
				contactPhone: null,
				contactEmail: null,
				contactMemberNo: null,
				paid: false,
				paidAt: null
			});
			expect(await membersOf(id)).toEqual([]);
		});

		it("lets go of the former contact's member number when somebody else becomes the contact, unless it says which number", async () => {
			const boss = (name: string, isLeader = true) => ({ ...scout(name), isLeader });
			const kim = { contactName: 'Kim Testsson', contactMemberNo: '3900101' };
			const members = [boss('Alva'), boss('Bo', false)];
			const numberAfter = async (from: Partial<typeof kim> & { contactIsLeader?: boolean }, change: Parameters<typeof update>[1]) => {
				const { id } = await create({ name: 'Ekorrarna', members, contactMemberNo: '3900101', ...from });
				await update(id, change);
				return (await patrolOf(id)).contactMemberNo;
			};
			const leads = { contactIsLeader: true };
			// Somebody else, or nobody.
			expect(await numberAfter(kim, { contactName: 'Lo Testsson' })).toBeNull();
			expect(await numberAfter(kim, { contactName: '' })).toBeNull();
			expect(await numberAfter(kim, leads)).toBeNull();
			expect(await numberAfter(leads, { leaderName: 'Bo Påhittad' })).toBeNull();
			expect(await numberAfter(leads, { contactName: 'Kim Testsson' })).toBeNull();
			expect(await numberAfter(leads, { members: [scout('Bo')] })).toBeNull();
			// The same person.
			expect(await numberAfter(kim, { contactName: 'kim  testsson', contactPhone: '070-9998877' })).toBe('3900101');
			expect(await numberAfter(kim, { leaderName: 'Bo Påhittad' })).toBe('3900101');
			expect(await numberAfter({ contactName: 'Alva Påhittad' }, leads)).toBe('3900101');
			expect(await numberAfter(leads, { contactIsLeader: false, contactName: 'Alva Påhittad' })).toBe('3900101');
			// Nobody was named before, so there is no former contact.
			expect(await numberAfter({}, { contactName: 'Kim Testsson' })).toBe('3900101');
			// Said outright.
			expect(await numberAfter(kim, { contactName: 'Lo Testsson', contactMemberNo: '3900202' })).toBe('3900202');
		});

		it('keeps the date paid while the patrol stays paid', async () => {
			const { id } = await create({ name: 'Ekorrarna' });
			await update(id, { paid: true });
			const { paidAt } = await patrolOf(id);
			expect(paidAt).toBeInstanceOf(Date);
			await update(id, { paid: true });
			expect((await patrolOf(id)).paidAt).toEqual(paidAt);
			await update(id, { paid: false });
			expect((await patrolOf(id)).paidAt).toBeNull();
		});

		it('writes a status event only when the status changes, and tells phones once per save', async () => {
			const { id } = await create({ name: 'Ekorrarna' });
			await update(id, { status: 'registered' });
			await update(id, { status: 'resigned', name: 'Ekorrarna' });
			expect(await db.select({ s: schema.statusEvent.status }).from(schema.statusEvent).where(eq(schema.statusEvent.patrolId, id))).toEqual([
				{ s: 'resigned' }
			]);
			expect(await notices()).toEqual(Array.from({ length: 3 }, () => ({ kind: 'patrol', entityId: id })));
		});

		it("does nothing to another competition's patrol, or one that is gone", async () => {
			const { id } = await create({ name: 'Ekorrarna' });
			const other = await newCompetition();
			expect(await inCompetition(withoutAccount(other.id), (c) => updatePatrol(c, id, { name: 'Kapad', members: [] }, by))).toBe(false);
			expect((await patrolOf(id)).name).toBe('Ekorrarna');
			await db.delete(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, id));
			expect(await update(id, { name: 'Borta', members: [scout('Alva')] })).toBe(false);
		});
	});

	describe('members saved again', () => {
		it('stay the same members when they remain, whatever the order, case or spaces', async () => {
			const { id } = await create({ name: 'Ekorrarna', members: [scout('Alva'), scout('Bo'), scout('Cleo')] });
			const [alva, bo] = await membersOf(id);
			await update(id, { members: [scout('Dan'), scout(' bo '), scout('Alva')] });
			const after = await membersOf(id);
			expect(after.map((m) => m.firstName).sort()).toEqual([' bo ', 'Alva', 'Dan']);
			expect(after.find((m) => m.firstName === 'Alva')?.id).toBe(alva.id);
			expect(after.find((m) => m.firstName === ' bo ')?.id).toBe(bo.id);
		});

		it('keep their kår when it is not mentioned, and change it when it is', async () => {
			const { id } = await create(full);
			await update(id, { members: [scout('Alva'), scout('Bo', 'Påhittad', ''), scout('Ny')] });
			expect((await membersOf(id)).map((m) => [m.firstName, m.troopText])).toEqual([
				['Alva', 'Testkåren'],
				['Bo', ''],
				['Ny', '']
			]);
		});

		it('two with the same name are told apart by their kår', async () => {
			const { id } = await create({ name: 'Ekorrarna', members: [scout('Kim', 'Påhittad', 'Annankåren'), scout('Kim', 'Påhittad', 'Testkåren')] });
			const [, second] = await membersOf(id);
			await update(id, { members: [scout('Kim', 'Påhittad', 'Testkåren')] });
			expect(await membersOf(id)).toEqual([second]);
		});

		it('through the manage link: contact and names change, the rest of the patrol stays', async () => {
			const { id } = await create({ ...full, trackId });
			const before = await patrolOf(id);
			await updateRegistration(comp.id, id, {
				contactName: 'Lo Låtsas',
				contactPhone: '070-765 43 21',
				contactEmail: 'lo@example.org',
				contactIsLeader: false,
				members: [following('Alva'), following('Nya')]
			});
			expect(await patrolOf(id)).toEqual({
				...before,
				contactName: 'Lo Låtsas',
				contactPhone: '070-765 43 21',
				contactEmail: 'lo@example.org',
				contactMemberNo: null
			});
			expect((await membersOf(id)).map((m) => [m.firstName, m.troopText])).toEqual([
				['Alva', 'Testkåren'],
				['Nya', '']
			]);
		});
	});

	describe('the patrol leader', () => {
		/** What every page, printout and search reads. */
		const shown = async (id: string) => {
			const p = (await loadPatrols(comp.id)).find((p) => p.id === id)!;
			return { leader: p.leaderName, contact: p.contactName, same: p.contactIsLeader };
		};

		it('is one of the members, or nobody', async () => {
			const { id } = await create({ name: 'Ekorrarna', members: [following('Alva'), leading('Bo')] });
			expect(await shown(id)).toEqual({ leader: 'Bo Påhittad', contact: null, same: false });
			await update(id, { members: [leading('Alva'), following('Bo')] });
			expect((await shown(id)).leader).toBe('Alva Påhittad');
			await update(id, { members: [following('Alva'), following('Bo')] });
			expect((await shown(id)).leader).toBeNull();
		});

		it('stays when members are saved again without a word about it, and goes with the member', async () => {
			const { id } = await create({ name: 'Ekorrarna', members: [scout('Alva'), leading('Bo')] });
			await update(id, { members: [scout('Cleo'), scout('bo'), scout('Alva')] });
			expect((await shown(id)).leader).toBe('bo Påhittad');
			await update(id, { name: 'Ekorrungarna' });
			expect((await shown(id)).leader).toBe('bo Påhittad');
			await update(id, { members: [scout('Alva')] });
			expect((await shown(id)).leader).toBeNull();
		});

		it("as the contact: a new name for the scout is the contact's new name, and it is stored once", async () => {
			const { id } = await create({
				name: 'Ekorrarna',
				contactIsLeader: true,
				contactName: 'Skrivs aldrig',
				contactPhone: '070-1',
				members: [leading('Alva', 'Ek')]
			});
			expect(await shown(id)).toEqual({ leader: 'Alva Ek', contact: 'Alva Ek', same: true });
			const [alva] = await membersOf(id);
			await update(id, { members: [{ id: alva.id, ...leading('Alva', 'Eklund') }] });
			expect(await shown(id)).toEqual({ leader: 'Alva Eklund', contact: 'Alva Eklund', same: true });
			expect(await patrolOf(id)).toMatchObject({ contactName: null, contactPhone: '070-1' });
		});

		it('as the contact: a new leader becomes the contact, and without a leader the contact has no name', async () => {
			const { id } = await create({ name: 'Ekorrarna', contactIsLeader: true, members: [leading('Alva'), following('Bo')] });
			await update(id, { members: [leading('Bo')] });
			expect((await shown(id)).contact).toBe('Bo Påhittad');
			await update(id, { members: [following('Bo')] });
			expect(await shown(id)).toEqual({ leader: null, contact: null, same: true });
		});

		it('is no longer the contact when the contact gets a name of their own', async () => {
			const { id } = await create({ name: 'Ekorrarna', contactIsLeader: true, members: [leading('Alva')] });
			await update(id, { contactIsLeader: false, contactName: 'Kim Testsson' });
			expect(await shown(id)).toEqual({ leader: 'Alva Påhittad', contact: 'Kim Testsson', same: false });
			await update(id, { contactIsLeader: true });
			expect((await shown(id)).contact).toBe('Alva Påhittad');
		});

		it('a contact name from somewhere that knows nothing about leaders: the same person stays the same, another replaces', async () => {
			const { id } = await create({ name: 'Ekorrarna', contactIsLeader: true, members: [leading('Alva')] });
			await update(id, { contactName: ' alva  påhittad' });
			expect((await shown(id)).same).toBe(true);
			await update(id, { contactName: '' });
			expect((await shown(id)).same).toBe(true);
			await update(id, { contactName: 'Kim Testsson' });
			expect(await shown(id)).toEqual({ leader: 'Alva Påhittad', contact: 'Kim Testsson', same: false });
		});

		it('by name: the one member called that, otherwise whoever leads already', async () => {
			const { id } = await create({ name: 'Ekorrarna', leaderName: ' bo påhittad ', members: [scout('Alva'), scout('Bo')] });
			expect((await shown(id)).leader).toBe('Bo Påhittad');
			await update(id, { leaderName: 'Alva Påhittad' }); // members not mentioned
			expect((await shown(id)).leader).toBe('Alva Påhittad');
			await update(id, { leaderName: 'Okänd Person' });
			await update(id, { leaderName: '' });
			expect((await shown(id)).leader).toBe('Alva Påhittad');
			await update(id, { leaderName: 'Bo Påhittad', members: [scout('Alva'), scout('Bo'), scout('Bo')] }); // which Bo?
			expect((await shown(id)).leader).toBe('Alva Påhittad');
		});
	});

	describe('the patrol leader through the manage link', () => {
		const contact = { contactIsLeader: true, contactName: '', contactPhone: '070-1112233', contactEmail: 'alva@example.org' };
		const registered = async () => {
			const { id } = await create({ name: 'Ekorrarna', ...contact, members: [leading('Alva'), following('Bo')] });
			const [alva, bo] = await membersOf(id);
			return { id, alva, bo };
		};
		const read = async (id: string) => (await loadPatrols(comp.id)).find((p) => p.id === id)!;

		it('can not be removed until another member is chosen', async () => {
			const { id, bo } = await registered();
			expect(await updateRegistration(comp.id, id, { ...contact, contactPhone: '070-9998877', members: [{ id: bo.id, ...following('Bo') }] })).toEqual({
				ok: false,
				reason: 'leader'
			});
			expect(await read(id)).toMatchObject({ leaderName: 'Alva Påhittad', contactPhone: '070-1112233' });
			expect(await membersOf(id)).toHaveLength(2);
		});

		it("another one who also becomes the contact: the former contact's ScoutID is let go, and what is left of theirs needs a look", async () => {
			const { id, alva, bo } = await registered();
			await update(id, { contactMemberNo: '3900101' });
			const members = [{ id: bo.id, ...leading('Bo') }];
			expect(await updateRegistration(comp.id, id, { ...contact, members })).toEqual({ ok: true, check: ['phone', 'email'] });
			expect(await read(id)).toMatchObject({ leaderName: 'Bo Påhittad', contactName: 'Bo Påhittad', contactMemberNo: null });
			// Back again, with new details in the same save: only what stays the same needs a look.
			const back = [leading(alva.firstName), { id: bo.id, ...following('Bo') }];
			expect(await updateRegistration(comp.id, id, { ...contact, contactPhone: '070-9998877', members: back })).toEqual({ ok: true, check: ['email'] });
			const alvaNow = (await membersOf(id))[0];
			const both = { ...contact, contactPhone: '070-1112233', contactEmail: 'bo@example.org' };
			const again = [
				{ id: alvaNow.id, ...following('Alva') },
				{ id: bo.id, ...leading('Bo') }
			];
			expect(await updateRegistration(comp.id, id, { ...both, members: again })).toEqual({ ok: true, check: [] });
		});

		it('another one who is not the contact: the contact and their ScoutID stay', async () => {
			const { id, alva, bo } = await registered();
			await update(id, { contactIsLeader: false, contactName: 'Kim Testsson', contactMemberNo: '3900101' });
			const members = [
				{ id: alva.id, ...following('Alva') },
				{ id: bo.id, ...leading('Bo') }
			];
			const res = await updateRegistration(comp.id, id, { ...contact, contactIsLeader: false, contactName: 'Kim Testsson', members });
			expect(res).toEqual({ ok: true, check: [] });
			expect(await read(id)).toMatchObject({ leaderName: 'Bo Påhittad', contactName: 'Kim Testsson', contactMemberNo: '3900101' });
		});

		it('a new name for the leader is no new contact', async () => {
			const { id, alva } = await registered();
			await update(id, { contactMemberNo: '3900101' });
			const members = [{ id: alva.id, ...leading('Alva', 'Eklund') }];
			expect(await updateRegistration(comp.id, id, { ...contact, members })).toEqual({ ok: true, check: [] });
			expect(await read(id)).toMatchObject({ contactName: 'Alva Eklund', contactMemberNo: '3900101' });
		});

		it('a patrol that never had one can still be changed without choosing', async () => {
			const { id } = await create({ name: 'Ekorrarna', contactName: 'Kim Testsson', members: [scout('Alva')] });
			const res = await updateRegistration(comp.id, id, { ...contact, contactIsLeader: false, contactName: 'Kim Testsson', members: [following('Alva')] });
			expect(res).toEqual({ ok: true, check: [] });
			expect(await read(id)).toMatchObject({ leaderName: null, contactPhone: '070-1112233' });
		});
	});

	describe('members with their id', () => {
		it('stay the same members under a new name, with their kår', async () => {
			const { id } = await create({ name: 'Ekorrarna', members: [scout('Alva', 'Ek', 'Testkåren'), scout('Bo')] });
			const [alva, bo] = await membersOf(id);
			await update(id, {
				members: [
					{ id: alva.id, ...scout('Bo') },
					{ id: bo.id, ...scout('Alva', 'Ek') }
				]
			}); // swapped names: the id decides
			expect(await membersOf(id)).toEqual([
				{ ...bo, firstName: 'Alva', lastName: 'Ek' },
				{ ...alva, firstName: 'Bo', lastName: 'Påhittad' }
			]);
		});

		it("another patrol's member, an unknown id or the same id twice is a new member, and the other patrol is untouched", async () => {
			const { id: other } = await create({ name: 'Vargarna', members: [{ ...scout('Cleo'), isLeader: true }] });
			const [cleo] = await membersOf(other);
			const { id } = await create({ name: 'Ekorrarna', members: [scout('Alva')] });
			const [alva] = await membersOf(id);
			await update(id, {
				members: [
					{ id: cleo.id, ...scout('Kapad'), isLeader: true },
					{ id: alva.id, ...scout('Alva') },
					{ id: alva.id, ...scout('Dubbel') },
					{ id: 'inte-ett-id', ...scout('Okänd') }
				]
			});
			expect(await membersOf(other)).toEqual([cleo]);
			const mine = await membersOf(id);
			expect(mine.map((m) => m.firstName)).toEqual(['Alva', 'Dubbel', 'Kapad', 'Okänd']);
			expect(mine[0].id).toBe(alva.id);
			expect(mine.some((m) => m.id === cleo.id)).toBe(false);
			expect(mine.filter((m) => m.isLeader).map((m) => m.firstName)).toEqual(['Kapad']);
		});
	});

	describe('a patrol number that is taken', () => {
		it('is refused, for a new patrol and an edit, and nothing is saved', async () => {
			const { id } = await create({ name: 'Ettan', number: 7 });
			const { id: second } = await create({ name: 'Tvåan', number: 8 });
			await expect(create({ name: 'Trean', number: 7 })).rejects.toBeInstanceOf(PatrolNumberTaken);
			await expect(update(second, { name: 'Ändrad', number: 7 })).rejects.toBeInstanceOf(PatrolNumberTaken);
			expect((await patrolOf(second)).name).toBe('Tvåan');
			await update(id, { number: 7, name: 'Ettan igen' });
			expect(await numbers()).toEqual([7, 8]);
		});

		it('by an edit under way: a registration waits for it and takes the next number', async () => {
			const { id } = await create({ name: 'Ettan' });
			let registered: ReturnType<typeof registerPatrol> | undefined;
			await inCompetition(withoutAccount(comp.id), async (c) => {
				await updatePatrol(c, id, { number: 102 }, by);
				registered = registerPatrol(comp.id, registration('Tvåan'));
				await new Promise((r) => setTimeout(r, 300));
			});
			expect(await registered).toMatchObject({ ok: true, number: 103 });
		});
	});

	describe('locks', () => {
		it('an edit does not wait for patrols being created', async () => {
			const { id } = await create({ name: 'Ettan' });
			const creating = async () => {
				expect(await update(id, { name: 'Ändrad' })).toBe(true); // would time out if it waited
			};
			await inCompetition(withoutAccount(comp.id), creating, { lock: 'edit' });
		});
	});

	describe('several patrols in one save', () => {
		it('creates and updates them, and tells phones once', async () => {
			const { id } = await create(full);
			const { ids: saved } = await inCompetition(
				withoutAccount(comp.id),
				(c) =>
					savePatrols(
						c,
						[
							{ id: null, values: { name: 'Nya ett', members: [scout('Dan')] } },
							{ id, values: { name: 'Ekorrarna', troop: 'Nykåren' } },
							{ id: null, values: { name: 'Nya två' } }
						],
						by
					),
				{ lock: 'edit' }
			);
			expect(saved).toHaveLength(3);
			expect(saved[1]).toBe(id);
			expect((await Promise.all(saved.map(patrolOf))).map((p) => [p.number, p.name, p.troop])).toEqual([
				[102, 'Nya ett', ''],
				[101, 'Ekorrarna', 'Nykåren'],
				[103, 'Nya två', '']
			]);
			expect(await notices()).toEqual([
				{ kind: 'patrol', entityId: id },
				{ kind: 'patrol', entityId: null }
			]);
		});

		it('two at once over the same patrols in opposite order both finish', async () => {
			const ids = (await Promise.all(Array.from({ length: 6 }, (_, i) => create({ name: `Patrull ${i}` })))).map((p) => p.id);
			const save = (list: string[], troop: string) =>
				inCompetition(
					withoutAccount(comp.id),
					(c) =>
						savePatrols(
							c,
							list.map((id) => ({ id, values: { troop } })),
							by
						),
					{ lock: 'edit' }
				);
			await Promise.all([save(ids, 'A'), save([...ids].reverse(), 'B')]);
			expect(new Set((await Promise.all(ids.map(patrolOf))).map((p) => p.troop)).size).toBe(1);
		});
	});

	describe("through the organiser's form", () => {
		const form = (over: Record<string, string>) => {
			const f = new FormData();
			for (const [k, v] of Object.entries({ name: 'Ekorrarna', number: '7', trackId: '', troop: '', status: 'registered', ...over })) f.set(k, v);
			return f;
		};

		/** The rows as the browser posts them; `leader` is the marked row. */
		const withMembers = (f: FormData, rows: { id?: string; first: string }[], leader?: number) => {
			for (const m of rows) {
				f.append('memberId', m.id ?? '');
				f.append('memberFirst', m.first);
				f.append('memberLast', 'Påhittad');
				f.append('memberTroop', '');
			}
			if (leader !== undefined) f.set('leader', String(leader));
			return f;
		};
		const saved = async () => (await loadPatrols(comp.id))[0];

		it('a patrol may be saved without a patrol leader, also when the contact is to be that person', async () => {
			expect(await savePatrol(withoutAccount(comp.id), null, withMembers(form({}), [{ first: 'Alva' }]))).toEqual({ number: 7 });
			expect(await saved()).toMatchObject({ leaderName: null, contactName: null, contactIsLeader: false });
			const { id } = await saved();
			await savePatrol(withoutAccount(comp.id), id, withMembers(form({ contactIsLeader: 'on', contactName: 'Kvar i fältet' }), [{ first: 'Alva' }]));
			expect(await saved()).toMatchObject({ leaderName: null, contactName: null, contactIsLeader: true });
		});

		it('the marked member leads, keeps leading under a new name, and the contact follows', async () => {
			await savePatrol(withoutAccount(comp.id), null, withMembers(form({ contactIsLeader: 'on' }), [{ first: 'Alva' }, { first: 'Bo' }], 1));
			const { id } = await saved();
			const [alva, bo] = await membersOf(id);
			await savePatrol(
				withoutAccount(comp.id),
				id,
				withMembers(
					form({ contactIsLeader: 'on' }),
					[
						{ id: bo.id, first: 'Bosse' },
						{ id: alva.id, first: 'Alva' }
					],
					0
				)
			);
			expect(await saved()).toMatchObject({ leaderName: 'Bosse Påhittad', contactName: 'Bosse Påhittad' });
			expect((await membersOf(id)).find((m) => m.firstName === 'Bosse')?.id).toBe(bo.id);
			await savePatrol(withoutAccount(comp.id), id, withMembers(form({ contactName: 'Kim Testsson' }), [{ id: bo.id, first: 'Bosse' }], 0));
			expect(await saved()).toMatchObject({ leaderName: 'Bosse Påhittad', contactName: 'Kim Testsson', contactIsLeader: false });
		});

		it('a number in use gives an error at the field, for a new patrol and an edit', async () => {
			await savePatrol(withoutAccount(comp.id), null, form({}));
			const { id } = await create({ name: 'Åttan', number: 8 });
			for (const patrolId of [null, id]) {
				const res = await savePatrol(withoutAccount(comp.id), patrolId, form({ name: 'Ny' }));
				expect(res.error?.data.errors).toEqual({ number: 'Nummer 7 används redan' });
			}
			expect((await patrolOf(id)).name).toBe('Åttan');
		});

		it('a status a phone has changed since the form was opened is kept, unless the organiser changed it too', async () => {
			const { id } = await create({ name: 'Ekorrarna', number: 7, status: 'active' });
			await savePatrol(withoutAccount(comp.id), id, form({ statusWas: 'registered', status: 'registered' }));
			expect((await patrolOf(id)).status).toBe('active');
			await savePatrol(withoutAccount(comp.id), id, form({ statusWas: 'registered', status: 'resigned' }));
			expect((await patrolOf(id)).status).toBe('resigned');
		});
	});
});
