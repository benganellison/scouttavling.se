/**
 * Integration test against the dev/CI database: what is deleted for good is really gone. A patrol and its
 * people have a name of their own in every place the app can write one, and afterwards the whole database is
 * searched for it, every table and column (whereStored), not only those we think of. For "Radera permanent"
 * and "Ta bort personuppgifter", also when something else happens at the same moment.
 * All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldCompetition } from './inCompetition.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';
import { whereStored } from './testing/whereStored.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('what is deleted for good (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const p = await import('./patrols.ts');
	const { registerPatrol, updateRegistration } = await import('./registration.ts');
	const { listConflicts } = await import('./reports.ts');
	const { anonymiseCompetition, archivedLinkTarget, personalDataLeft } = await import('./anonymise.ts');
	const { personalDataFile } = await import('./testing/personalDataFile.ts');
	const { personalDataOverdue } = await import('./siteAdmin.ts');
	const { computeResults, loadResultsInput } = await import('./results.ts');
	const { redeemInvite } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { syncCommands } = await import('./field/commands.ts');
	const { leadRequest } = await import('./field/lead.ts');
	const { generateDeviceKey, signCommand, signLeadRequest, uuidv7 } = await import('#lib/field/protocol.ts');
	const { sha256 } = await import('./auth.ts');
	const { and, eq, inArray, sql } = await import('drizzle-orm');
	const { savePatrol } = await import('../../routes/admin/[slug]/patrols/patrolForm.server.ts');
	const { randomBytes } = await import('node:crypto');
	type Phone = { deviceId: string; privateKey: CryptoKey; ctx: Awaited<ReturnType<typeof authenticateDevice>>; seq: number };

	const run = randomBytes(4).toString('hex');
	const comps: string[] = [];
	const users: string[] = [];
	let owner: string, helper: string;
	let comp: typeof schema.competition.$inferSelect;
	/** In everything that is about the removed patrol's people. One for each test. */
	let MARK: string;
	let trackId: string, itemId: string, otherItem: string;
	let volunteer: Phone, other: Phone, lead: Phone;

	beforeAll(async () => {
		const rows = await db
			.insert(schema.appUser)
			.values(['Ägare', 'Hjälpare'].map((name) => ({ memberNo: `t-nl-${run}-${name}`, name: `${name} Påhittad` })))
			.returning();
		users.push(...rows.map((u) => u.id));
		[owner, helper] = users;
	});
	beforeEach(freshCompetition);
	async function freshCompetition() {
		[comp] = await db
			.insert(schema.competition)
			.values({
				slug: `nothing-${run}-${comps.length}`,
				name: 'Raderingstest',
				startDate: '2099-05-15',
				endDate: '2099-05-15',
				status: 'live',
				registrationOpen: true,
				followEnabled: true,
				patrolCodeKey: 'k'
			})
			.returning();
		MARK = `zebra${run}${comps.push(comp.id)}x`;
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: owner, role: 'owner' });
		[{ id: trackId }] = await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 }).returning();
		const stations = await db
			.insert(schema.station)
			.values(['Knopar', 'Eld'].map((name, i) => ({ competitionId: comp.id, sort: i + 1, name })))
			.returning();
		const items = await db
			.insert(schema.scoreItem)
			.values(stations.map((s) => ({ stationId: s.id, sort: 1, name: s.name, mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false })))
			.returning();
		[itemId, otherItem] = items.map((i) => i.id);
		volunteer = await join(stations[0].id, false);
		other = await join(stations[0].id, false);
		lead = await join(stations[0].id, true);
	}
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
		if (users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, users));
	});

	async function join(stationId: string, isLead: boolean): Promise<Phone> {
		const secret = randomBytes(16).toString('base64url');
		await db.insert(schema.invite).values({ competitionId: comp.id, stationId, role: 'station_volunteer', lead: isLead, secretHash: await sha256(secret) });
		const { privateKey, publicJwk } = await generateDeviceKey();
		const { grant, deviceId } = await redeemInvite({ secret, displayName: 'Funktionär', publicJwk });
		const request = new Request('http://localhost/', { headers: { authorization: `Grant ${grant}` } });
		return { deviceId, privateKey, ctx: await authenticateDevice(request, comp.slug), seq: 0 };
	}
	const at = () => new Date().toISOString();
	/** As the phone sends it: signed, and stored in the command log. */
	const signed = (phone: Phone, type: string, payload: Record<string, unknown>) =>
		signCommand(phone.privateKey, {
			v: 1,
			competitionId: comp.id,
			deviceId: phone.deviceId,
			commandId: uuidv7(),
			deviceSeq: ++phone.seq,
			clientNow: at(),
			prev: null,
			baseVersion: 0,
			type,
			payload
		} as never);
	const send = async (phone: Phone, type: string, payload: Record<string, unknown>) =>
		(await syncCommands(phone.ctx, [await signed(phone, type, payload)])).results[0];
	const score = (phone: Phone, patrolId: string, value: number, note = `${MARK} grät ${value}`) =>
		send(phone, 'SetScore', { patrolId, itemId, value, style: null, note });
	const ask = async (body: Record<string, unknown>) =>
		leadRequest(
			lead.ctx,
			await signLeadRequest(lead.privateKey, { v: 1, requestId: uuidv7(), deviceId: lead.deviceId, competitionId: comp.id, clientNow: at(), ...body } as never)
		);

	const organiser = () => ({ via: 'organiser' as const, userId: helper });
	const actor = () => ({ kind: 'user' as const, userId: owner });
	const registration = (name: string, scouts = [name, `Bo ${name}`]) => ({
		patrolName: `Patrull ${name}`,
		troop: `Kår ${name}`,
		trackId,
		members: scouts.map((firstName, i) => ({ firstName, lastName: `Efter ${name}`, isLeader: i === 0 })),
		contactIsLeader: false,
		contactName: `Kontakt ${name}`,
		contactPhone: `070-${name}`,
		contactEmail: `${name}@example.org`
	});
	/** What the manage page sends: not the patrol's name, kår or class. */
	const managed = (name: string) => {
		const { patrolName: _, troop: __, trackId: ___, ...rest } = registration(name);
		return rest;
	};
	async function register(name: string) {
		const made = await registerPatrol(comp.id, registration(name));
		if (!made.ok) throw new Error(made.reason);
		const [row] = await db
			.select()
			.from(schema.patrol)
			.where(and(eq(schema.patrol.competitionId, comp.id), eq(schema.patrol.number, made.number)));
		return { ...made, id: row.id };
	}
	/** A patrol with something in every place that can hold its name, then removed. */
	async function removedPatrol() {
		const made = await register(MARK);
		const { id } = made;
		await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { contactMemberNo: MARK, paid: true }, organiser()));
		await score(volunteer, id, 12);
		await score(other, id, 15);
		await send(volunteer, 'SetNote', { patrolId: id, itemId, note: `${MARK} mår bättre` });
		const [conflict] = await listConflicts(comp.id);
		expect(await ask({ type: 'Decide', conflictId: conflict.id, seen: conflict.seen, choice: { use: 'report', deviceId: other.deviceId } })).toMatchObject({
			ok: true
		});
		const [s] = await db.select().from(schema.score).where(eq(schema.score.patrolId, id));
		expect(await ask({ type: 'Correct', patrolId: id, itemId, baseVersion: s.version, seen: null, value: 9, style: null })).toMatchObject({ ok: true });
		// A phone whose code was replaced: parked for competition management.
		expect(
			await syncCommands({ ...volunteer.ctx, superseded: true }, [
				await signed(volunteer, 'SetScore', { patrolId: id, itemId, value: 3, style: null, note: MARK })
			])
		).toMatchObject({
			results: [{ result: 'quarantined' }]
		});
		// One that was refused: the station isn't theirs.
		expect(await send(volunteer, 'SetScore', { patrolId: id, itemId: otherItem, value: 3, style: null, note: MARK })).toMatchObject({ result: 'rejected' });
		await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members: registration(MARK).members.slice(0, 1) }, organiser()));
		expect(await inCompetition(withoutAccount(comp.id), (c) => p.removePatrol(c, id, organiser()))).toBe('removed');
		return made;
	}
	/** The organiser's form as the browser sends it, with a leader and a contact who have the mark. */
	function patrolForm(number: number): FormData {
		const form = new FormData();
		const fields = { name: 'Kvar', number: String(number), status: 'registered', statusWas: 'registered', contactName: MARK, contactPhone: '070-1' };
		for (const [name, value] of Object.entries(fields)) form.set(name, value);
		form.append('memberFirst', MARK);
		form.append('memberLast', 'Påhittad');
		return form;
	}
	const pause = (ms = 250) => new Promise((r) => setTimeout(r, ms));
	/** Runs `second` while `first` has done its work but not committed. */
	async function during<A, B>(first: (c: HeldCompetition<'edit'>) => Promise<A>, second: () => Promise<B>): Promise<{ first: A; second: B }> {
		let running!: Promise<B>;
		const a = await inCompetition(
			withoutAccount(comp.id),
			async (c) => {
				const r = await first(c);
				running = second();
				running.catch(() => {});
				await pause();
				return r;
			},
			{ lock: 'edit' }
		);
		return { first: a, second: await running };
	}
	const close = () => db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, comp.id));
	const stored = (text = MARK) => whereStored(db, text);
	const results = async () => computeResults(await loadResultsInput(comp));

	it('the search finds the name wherever it is', async () => {
		await removedPatrol();
		expect(await stored()).toEqual([
			'command.payload',
			'member.first_name',
			'member.last_name',
			'patrol.contact_email',
			'patrol.contact_member_no',
			'patrol.contact_name',
			'patrol.contact_phone',
			'patrol.name',
			'patrol.troop',
			'report.note',
			'score.note'
		]);
	});

	describe('Radera permanent', () => {
		it('of a patrol leaves its name in no table, and its id only in the audit log and the change log', async () => {
			const { id } = await removedPatrol();
			expect(await inCompetition(withoutAccount(comp.id), (c) => p.deletePatrolForever(c, id, actor()), { lock: 'edit' })).toBe('deleted');
			expect(await stored()).toEqual([]);
			expect(await stored(id)).toEqual(['audit_log.details', 'change_log.entity_id']);
		});

		it('of a patrol while a phone sends something that is refused keeps nothing of what was sent', async () => {
			const { id } = await removedPatrol();
			const r = await during(
				(c) => p.deletePatrolForever(c, id, actor()),
				() => send(volunteer, 'SetScore', { patrolId: id, itemId: otherItem, value: 3, style: null, note: MARK })
			);
			expect(r).toMatchObject({ first: 'deleted', second: { result: 'rejected' } });
			expect(await stored()).toEqual([]);
			expect(await score(volunteer, id, 4)).toMatchObject({ result: 'rejected' });
			expect(await stored()).toEqual([]);
		});

		it('of a member leaves their name in no table', async () => {
			const { id } = await register('Kvar');
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members: registration('Kvar', ['Alva', MARK]).members }, organiser()));
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members: registration('Kvar', ['Alva']).members }, organiser()));
			const [gone] = (await p.removedIn(comp.id)).members.filter((m) => m.firstName === MARK);
			expect(await stored()).toEqual(['member.first_name']);
			expect(await inCompetition(withoutAccount(comp.id), (c) => p.deleteMemberForever(c, gone.id, actor()))).toBe('deleted');
			expect(await stored()).toEqual([]);
			expect(await stored(gone.id)).toEqual(['audit_log.details']);
		});

		it('of a patrol leader who is the contact takes the contact details too: they are the same person’s', async () => {
			const made = await registerPatrol(comp.id, {
				...registration('Kvar', [MARK, 'Bo']),
				contactIsLeader: true,
				contactName: '',
				contactPhone: MARK,
				contactEmail: `${MARK}@example.org`
			});
			if (!made.ok) throw new Error(made.reason);
			const [{ id }] = await db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id));
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { contactMemberNo: MARK }, organiser()));
			await inCompetition(withoutAccount(comp.id), (c) => p.removePatrol(c, id, organiser()));
			const leader = (await p.removedIn(comp.id)).patrols[0].members.find((m) => m.isLeader)!;
			expect(await inCompetition(withoutAccount(comp.id), (c) => p.deleteMemberForever(c, leader.id, actor()))).toBe('deleted');
			expect(await stored()).toEqual([]);
			expect((await p.removedIn(comp.id)).patrols[0].members.map((m) => m.firstName)).toEqual(['Bo']);
		});

		describe('of a patrol leader who was the contact, whatever happened before', () => {
			const edit = <T>(fn: (c: HeldCompetition<'edit'>) => Promise<T>) => inCompetition(withoutAccount(comp.id), fn, { lock: 'edit' });
			const scout = (firstName: string, isLeader?: boolean) => ({ firstName, lastName: 'Påhittad', isLeader });
			const importing = () => ({ via: 'import' as const, userId: helper });
			/** The leader is the contact, by name or as "Samma som patrulledare". Everything about them has the mark. */
			async function led(contact: { contactIsLeader: true } | { contactName: string } = { contactIsLeader: true }) {
				const members = [scout(MARK, true), scout('Bo', false)];
				const values = { name: 'Kvar', members, ...contact, contactPhone: MARK, contactEmail: `${MARK}@example.org`, contactMemberNo: MARK };
				const { id } = await edit((c) => p.createPatrol(c, values, organiser()));
				return id;
			}
			const remove = (id: string) => edit((c) => p.removePatrol(c, id, organiser()));
			const update = (id: string, values: Parameters<typeof p.updatePatrol>[2]) => edit((c) => p.updatePatrol(c, id, values, organiser()));
			const memberNamed = async (id: string, name: string) =>
				(await db.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, id))).find((m) => m.firstName === name)!.id;
			const deleteMember = async (id: string, name = MARK) => {
				const member = await memberNamed(id, name);
				return edit((c) => p.deleteMemberForever(c, member, actor()));
			};
			const contactDetails = ['patrol.contact_email', 'patrol.contact_member_no', 'patrol.contact_phone'];

			const orders: Record<string, (id: string) => Promise<unknown>> = {
				'removed in the form, and nobody else leads': (id) => update(id, { members: [scout('Bo', false)] }),
				'removed by an import': (id) => edit((c) => p.savePatrols(c, [{ id, values: { members: [scout('Bo')] } }], importing())),
				'no longer patrol leader, but still a member': (id) => update(id, { members: [scout(MARK, false), scout('Bo', false)] }),
				'removed, and restored as a member': async (id) => {
					await update(id, { members: [scout('Bo', false)] });
					const member = await memberNamed(id, MARK);
					expect(await edit((c) => p.restoreMember(c, member))).toBe('restored');
				},
				'removed with a patrol that came back and was removed again': async (id) => {
					await update(id, { members: [scout('Bo', false)] });
					await remove(id);
					await edit((c) => p.restorePatrol(c, id));
				}
			};
			it.each(Object.keys(orders))('%s', async (what) => {
				const id = await led();
				await orders[what](id);
				await remove(id);
				expect(await deleteMember(id)).toBe('deleted');
				expect(await stored()).toEqual([]);
			});

			it('named as the contact, and removed before the patrol', async () => {
				const id = await led({ contactName: `${MARK} Påhittad` });
				await update(id, { members: [scout('Bo', false)] });
				await remove(id);
				expect(await deleteMember(id)).toBe('deleted');
				expect(await stored()).toEqual([]);
			});

			it('deleted while the patrol is present: it keeps its contact, and all of it goes with the patrol', async () => {
				const id = await led();
				await update(id, { members: [scout('Bo', false)] });
				expect(await deleteMember(id)).toBe('deleted');
				expect(await stored()).toEqual(contactDetails.filter((c) => c !== 'patrol.contact_member_no'));
				await remove(id);
				expect(await edit((c) => p.deletePatrolForever(c, id, actor()))).toBe('deleted');
				expect(await stored()).toEqual([]);
			});

			it('somebody else leads now: the contact is theirs, and goes with them', async () => {
				const id = await led();
				await update(id, { members: [scout('Bo', true)], contactMemberNo: '' });
				await remove(id);
				const contactGoesWith = async () => (await p.removedIn(comp.id)).patrols[0].members.filter((m) => m.contactGoes).map((m) => m.firstName);
				expect(await contactGoesWith()).toEqual(['Bo']);
				expect(await deleteMember(id)).toBe('deleted');
				expect(await stored()).toEqual(['patrol.contact_email', 'patrol.contact_phone']);
				expect(await deleteMember(id, 'Bo')).toBe('deleted');
				expect(await stored()).toEqual([]);
			});
		});

		it('of a member is not undone by a form or manage page that was open before', async () => {
			const { id } = await register('Kvar');
			const members = registration('Kvar', ['Alva', MARK]).members;
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members }, organiser()));
			const open = await db.select().from(schema.member).where(eq(schema.member.patrolId, id));
			const page = open.map(({ id, firstName, lastName, isLeader }) => ({ id, firstName, lastName, isLeader }));
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members: members.slice(0, 1) }, organiser()));
			await inCompetition(withoutAccount(comp.id), (c) => p.deleteMemberForever(c, page.find((m) => m.firstName === MARK)!.id, actor()));
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, { members: page }, organiser()));
			expect(await updateRegistration(comp.id, id, { ...managed('Kvar'), members: page })).toMatchObject({ ok: true });
			expect(await stored()).toEqual([]);
			expect((await db.select().from(schema.member).where(eq(schema.member.patrolId, id))).map((m) => [m.firstName, m.isLeader])).toEqual([['Alva', true]]);
		});
	});

	describe('Ta bort personuppgifter', () => {
		const anonymise = () => anonymiseCompetition(withoutAccount(comp.id), actor());

		it('leaves nothing of a removed patrol but its number and that its links are archived, and the same results', async () => {
			const left = await register('Kvar');
			await score(volunteer, left.id, 7, 'Kommentar');
			const gone = await removedPatrol();
			const [before, statusBefore] = [await results(), (await db.select().from(schema.patrol).where(eq(schema.patrol.id, left.id)))[0].status];
			await close();
			expect(await anonymise()).toEqual({ patrols: 1, changed: true });
			expect(await stored()).toEqual([]);
			expect(await stored(gone.id)).toEqual(['change_log.entity_id']);
			expect(await results()).toEqual(before);
			expect(
				(await db.select().from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.competitionId, comp.id))).map((x) => [x.number, x.status])
			).toEqual([[left.number, statusBefore]]);
			expect(await db.select().from(schema.retiredPatrolNumber).where(eq(schema.retiredPatrolNumber.competitionId, comp.id))).toEqual([
				{ competitionId: comp.id, number: gone.number }
			]);
			for (const token of [gone.manageToken, gone.followToken]) expect(await archivedLinkTarget(token)).toBe(`/arkiverad/${comp.slug}`);
			expect(await personalDataLeft(comp.id)).toEqual({ patrols: 0, other: false });
			const log = await db
				.select()
				.from(schema.auditLog)
				.where(and(eq(schema.auditLog.competitionId, comp.id), eq(schema.auditLog.action, 'competition.anonymise')));
			expect(log.map((r) => r.details)).toEqual([{ patrols: 1, removedPatrols: 1, removedMembers: 0 }]);
		});

		it('is asked for when a removed patrol is all there is, also one without contact, links and members', async () => {
			for (const t of [schema.device, schema.invite]) await db.delete(t).where(eq(t.competitionId, comp.id));
			await db.update(schema.competition).set({ endDate: '2026-05-15', startDate: '2026-05-15' }).where(eq(schema.competition.id, comp.id));
			const overdue = async () => (await personalDataOverdue()).find((r) => r.slug === comp.slug);
			const { id } = await inCompetition(withoutAccount(comp.id), (c) => p.createPatrol(c, { name: MARK }, organiser()), { lock: 'edit' });
			expect([await personalDataLeft(comp.id), await overdue()]).toEqual([{ patrols: 0, other: false }, undefined]);
			await db.execute(sql`update patrol set removed_at = now() where id = ${id}`);
			expect([await personalDataLeft(comp.id), await overdue()]).toMatchObject([{ patrols: 1, other: false }, { patrols: 1 }]);
			await close();
			await anonymise();
			expect([await personalDataLeft(comp.id), await overdue(), await stored()]).toEqual([{ patrols: 0, other: false }, undefined, []]);
		});

		it('comes after an export that says what is removed, when, by whom and which way', async () => {
			await register('Kvar');
			await removedPatrol();
			const file = await personalDataFile(comp.id);
			const removed = { at: expect.any(Date), by: 'Hjälpare Påhittad', via: 'organiser' };
			const none = { at: null, by: null, via: null };
			expect(file.patrols).toMatchObject([
				{ number: 101, removed: none, members: [{ removed: none }, { removed: none }] },
				{ number: 102, name: `Patrull ${MARK}`, removed, contact: { name: `Kontakt ${MARK}` } }
			]);
			const members = file.patrols[1].members.map((m) => [m.firstName, (m.removed as { via: string | null }).via]).sort();
			expect(members).toEqual(
				[
					[`Bo ${MARK}`, 'organiser'],
					[MARK, null]
				].sort()
			);
			expect(JSON.stringify(file)).toContain(`${MARK} mår bättre`);
		});

		/** What can come from a page or a phone that was there before: each must save nothing about a person. */
		const late = (r: { id: string; left: string; member: string }) => {
			const edit = <T>(fn: (c: HeldCompetition<'edit'>) => Promise<T>) => inCompetition(withoutAccount(comp.id), fn, { lock: 'edit' });
			const values = { members: registration(MARK).members, contactName: MARK, contactPhone: MARK };
			const importing = { via: 'import' as const, userId: helper };
			return {
				'restoring the patrol': () => edit((c) => p.restorePatrol(c, r.id)),
				'restoring a member': () => edit((c) => p.restoreMember(c, r.member)),
				'removing a patrol': () => edit((c) => p.removePatrol(c, r.left, organiser())),
				'the form of a patrol': () => savePatrol(withoutAccount(comp.id), r.left, patrolForm(101), helper),
				'the form of the removed patrol': () => savePatrol(withoutAccount(comp.id), r.id, patrolForm(102), helper),
				'the form of a new patrol': () => savePatrol(withoutAccount(comp.id), null, patrolForm(103), helper),
				'a registration': () => registerPatrol(comp.id, registration(MARK)),
				'the manage page': () => updateRegistration(comp.id, r.left, managed(MARK)),
				'an import that updates': () => edit((c) => p.savePatrols(c, [{ id: r.left, values }], importing)),
				'an import that restores': () => edit((c) => p.savePatrols(c, [{ id: r.id, restore: true, values }], importing)),
				'an import with a new patrol': () => edit((c) => p.savePatrols(c, [{ id: null, values: { name: 'Ny', ...values } }], importing)),
				'a report about the removed patrol': () => score(volunteer, r.id, 5),
				'a report about another patrol': () => score(other, r.left, 5),
				'a station lead’s correction': () => ask({ type: 'Correct', patrolId: r.left, itemId, baseVersion: null, seen: null, value: 9, style: null })
			};
		};
		async function setup() {
			const left = (await register('Kvar')).id;
			const { id } = await removedPatrol();
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, left, { members: registration('Kvar', ['Alva', MARK]).members }, organiser()));
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, left, { members: registration('Kvar', ['Alva']).members }, organiser()));
			const member = (await p.removedIn(comp.id)).members.find((m) => m.firstName === MARK)!.id;
			await close();
			return { id, left, member };
		}
		async function nothingLeft(what: string) {
			// A restore that came first makes it an ordinary patrol: its name and kår stay, as for the others.
			const back = await db.$count(schema.patrol, and(eq(schema.patrol.competitionId, comp.id), eq(schema.patrol.name, `Patrull ${MARK}`)));
			expect(await stored(), what).toEqual(back ? ['patrol.name', 'patrol.troop'] : []);
			expect(await personalDataLeft(comp.id), what).toEqual({ patrols: 0, other: false });
			expect((await p.removedIn(comp.id)).patrols, what).toEqual([]);
		}

		it('can’t be undone, or anything brought back, by a page or phone from before', async () => {
			const r = await setup();
			await anonymise();
			for (const [what, act] of Object.entries(late(r))) {
				await act().catch(() => {});
				expect(await stored(), what).toEqual([]);
				await nothingLeft(what);
			}
		}, 60_000);

		it('leaves nothing when something else arrives while it runs', async () => {
			const r = await setup();
			// All of them queue behind the removal, which has done its work but isn't finished.
			let waiting!: Promise<unknown>;
			await db.transaction(async (tx) => {
				await tx.select().from(schema.competition).where(eq(schema.competition.id, comp.id)).for('update');
				const { removePersonalData } = await import('./personalData.ts');
				await removePersonalData(tx, comp.id);
				await tx.update(schema.competition).set({ anonymisedAt: new Date() }).where(eq(schema.competition.id, comp.id));
				waiting = Promise.allSettled(Object.values(late(r)).map((act) => act()));
				await pause(1000);
			});
			await waiting;
			expect(await stored()).toEqual([]);
			await nothingLeft('at the same time');
		});

		it('and a form saved at the same time: both go through, whichever comes first', async () => {
			const { left } = await setup();
			// The form holds what it holds before it writes, and the removal comes in between.
			const saves = Array.from({ length: 6 }, () => savePatrol(withoutAccount(comp.id), left, patrolForm(101), helper));
			const done = await Promise.allSettled([
				...saves,
				anonymise(),
				...Array.from({ length: 6 }, () => savePatrol(withoutAccount(comp.id), left, patrolForm(101), helper))
			]);
			// A form that comes after it is told that the competition is archived.
			const failed = done.flatMap((r) => (r.status === 'rejected' && (r.reason as { status?: number }).status !== 409 ? [r.reason] : []));
			expect(failed).toEqual([]);
			await nothingLeft('the form');
		});

		it('leaves nothing when it arrives while something else runs', async () => {
			const names = Object.keys(late({ id: '', left: '', member: '' }));
			for (const what of names) {
				const r = await setup();
				const [first] = await Promise.allSettled([anonymise(), late(r)[what as keyof ReturnType<typeof late>]()]);
				// Not stopped by a deadlock either: everything here takes the competition first.
				expect(first, what).toMatchObject({ status: 'fulfilled' });
				await nothingLeft(what);
				await freshCompetition();
			}
		}, 180_000);
	});
});
