/**
 * Integration test against the dev/CI database: the pages where organisers remove, undo, restore and
 * permanently delete ("Borttagna", the patrol list after a removal, the patrol's form), and the contact's
 * pages while that happens. Who may do what is tested on every action. The rules themselves are tested in
 * lib/server/removal.db.test.ts. All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from '#lib/server/testing/dbTestEnv.ts';
import { aReason } from '#lib/server/testing/reason.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('pages for removed patrols and members (database)', async () => {
	const { db, schema } = await import('#lib/server/db/index.ts');
	const { inCompetition } = await import('#lib/server/inCompetition.ts');
	const { withoutAccount } = await import('#lib/server/right.ts');
	const p = await import('#lib/server/patrols.ts');
	const { registerPatrol } = await import('#lib/server/registration.ts');
	const { listAudit } = await import('#lib/server/audit.ts');
	const { eq, inArray } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');
	const removedPage = await import('./+page.server.ts');
	const listPage = await import('../+page.server.ts');
	const editPage = await import('../[nr]/edit/+page.server.ts');
	const paperPage = await import('../../live/paper/+page.server.ts');
	const managePage = await import('../../../../m/[token]/+page.server.ts');
	const followPage = await import('../../../../folj/[token]/+page.server.ts');

	const run = randomBytes(4).toString('hex');
	const users = {} as Record<'owner' | 'organiser' | 'hq' | 'outsider' | 'admin', string>;
	/** `nobody` is not signed in: a volunteer's phone or a contact with a link. */
	type Who = keyof typeof users | 'nobody';
	const comps: string[] = [];
	let comp: typeof schema.competition.$inferSelect;
	let trackId: string;

	/** What SvelteKit gives a page's load and actions, as far as these use it. */
	function event(who: Who, opts: { form?: [string, string][]; search?: string; params?: Record<string, string>; headers?: Record<string, string> } = {}) {
		const url = new URL(`http://localhost/admin/${comp.slug}/patrols${opts.search ?? ''}`);
		const headers: Record<string, string> = {};
		return {
			url,
			params: { slug: comp.slug, ...opts.params },
			request: new Request(url, opts.form ? { method: 'POST', body: new URLSearchParams(opts.form), headers: opts.headers } : {}),
			locals: { user: who === 'nobody' ? null : { id: users[who], name: who, siteAdmin: who === 'admin' } },
			depends: () => {},
			getClientAddress: () => '127.0.0.1',
			setHeaders: (h: Record<string, string>) => void Object.assign(headers, h),
			headers
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- one stand-in for every route's own event type
		} as any;
	}
	/** An action or a load, with what it threw (a redirect or an error) as its answer. */
	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- pages answer with different things
	const answer = async (run: () => unknown): Promise<any> => {
		try {
			return await run();
		} catch (e) {
			return e;
		}
	};
	type Action = keyof typeof removedPage.actions;
	const act = (who: Who, action: Action, ...form: [string, string][]) => answer(() => removedPage.actions[action](event(who, { form })));
	const removed = async (who: Who = 'owner') => answer(() => removedPage.load(event(who)));
	const list = async (who: Who, search = '') => answer(() => listPage.load(event(who, { search })));
	const edit = async (who: Who, nr: number) => answer(() => editPage.load(event(who, { params: { nr: String(nr) } })));
	const removeByForm = (who: Who, nr: number) => answer(() => editPage.actions.delete(event(who, { params: { nr: String(nr) }, form: [] })));

	const scout = (firstName: string, isLeader = false) => ({ firstName, lastName: 'Påhittad', isLeader });
	const by = () => ({ via: 'organiser' as const, userId: users.organiser });
	const create = (name: string, members = [scout('Alva', true), scout('Bo')]) =>
		inCompetition(withoutAccount(comp.id), (c) => p.createPatrol(c, { name, trackId, members }, by()), { lock: 'edit' });
	const remove = (id: string) => inCompetition(withoutAccount(comp.id), (c) => p.removePatrol(c, id, by()));
	const update = (id: string, values: Parameters<typeof p.updatePatrol>[2]) =>
		inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, id, values, by()));
	const state = async () => ({
		patrols: await db
			.select()
			.from(schema.patrolWithRemoved)
			.where(eq(schema.patrolWithRemoved.competitionId, comp.id))
			.orderBy(schema.patrolWithRemoved.number),
		members: await db
			.select({ m: schema.memberWithRemoved })
			.from(schema.memberWithRemoved)
			.innerJoin(schema.patrolWithRemoved, eq(schema.patrolWithRemoved.id, schema.memberWithRemoved.patrolId))
			.where(eq(schema.patrolWithRemoved.competitionId, comp.id))
			.orderBy(schema.memberWithRemoved.firstName)
	});
	const memberId = async (firstName: string) => (await state()).members.find(({ m }) => m.firstName === firstName)!.m.id;
	/** The organiser's form as the browser sends it, with these members (first names). */
	async function saveForm(who: Who, nr: number, keep: string[]) {
		const { patrol } = await edit(who, nr);
		const members = patrol.members.filter((m: { firstName: string }) => keep.includes(m.firstName));
		const form: [string, string][] = [
			...(['name', 'trackId', 'troop', 'contactName', 'contactPhone', 'contactEmail', 'contactMemberNo', 'status'] as const).map((k): [string, string] => [
				k,
				patrol[k]
			]),
			['number', String(nr)],
			['statusWas', patrol.status],
			...members.flatMap((m: { id: string; firstName: string; lastName: string; troopText: string }): [string, string][] => [
				['memberId', m.id],
				['memberFirst', m.firstName],
				['memberLast', m.lastName],
				['memberTroop', m.troopText]
			])
		];
		return answer(() => editPage.actions.save(event(who, { params: { nr: String(nr) }, form })));
	}
	/** Where a redirect goes, as the search part of the patrol list. */
	const search = (res: { status: number; location: string }) => {
		expect(res).toMatchObject({ status: 303 });
		return new URL(res.location, 'http://localhost').search;
	};

	beforeAll(async () => {
		for (const who of ['owner', 'organiser', 'hq', 'outsider', 'admin'] as const) {
			const [u] = await db
				.insert(schema.appUser)
				.values({ memberNo: `t-rp-${who}-${run}`, name: `${who} Påhittad` })
				.returning();
			users[who] = u.id;
		}
		await db.insert(schema.siteAdmin).values({ userId: users.admin, grantedBy: 'test', reason: 'Testar tillfällig åtkomst' });
	});
	beforeEach(async () => {
		[comp] = await db
			.insert(schema.competition)
			.values({
				slug: `removedpages-${run}-${comps.length}`,
				name: 'Sidtest',
				startDate: '2099-05-15',
				endDate: '2099-05-15',
				status: 'live',
				registrationOpen: true,
				followEnabled: true,
				patrolCodeKey: 'k'
			})
			.returning();
		comps.push(comp.id);
		await db
			.insert(schema.competitionMember)
			.values((['owner', 'organiser', 'hq'] as const).map((role) => ({ competitionId: comp.id, userId: users[role], role })));
		await db.insert(schema.siteAdminAccess).values({
			userId: users.admin,
			competitionId: comp.id,
			role: 'organiser',
			reason: aReason('Hjälper till på plats'),
			expiresAt: new Date(Date.now() + 3600_000)
		});
		[{ id: trackId }] = await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 }).returning();
	});
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
		for (const id of Object.values(users)) await db.delete(schema.appUser).where(eq(schema.appUser.id, id));
	});

	describe('Borttagna', () => {
		it('shows what was removed, when, and by whom or which way', async () => {
			const { id } = await create('Ekorrarna');
			await create('Vargarna', [scout('Cleo', true), scout('Dan'), scout('Eva')]);
			await remove(id);
			const wolves = (await state()).patrols.find((x) => x.name === 'Vargarna')!.id;
			await update(wolves, { members: [scout('Cleo', true), scout('Eva')] });
			await inCompetition(withoutAccount(comp.id), (c) => p.updatePatrol(c, wolves, { members: [scout('Cleo', true)] }, { via: 'manage_link', userId: null }));

			const page = await removed('organiser');
			expect(page.patrols).toMatchObject([
				{ number: 101, name: 'Ekorrarna', track: 'Spårare', removedVia: 'organiser', removedBy: 'organiser Påhittad', removedAt: expect.any(Date) }
			]);
			expect(page.patrols[0].members.map((m: { firstName: string }) => m.firstName)).toEqual(['Alva', 'Bo']);
			expect(page.members).toMatchObject([
				{ firstName: 'Eva', patrolNumber: 102, removedVia: 'manage_link', removedBy: null },
				{ firstName: 'Dan', patrolNumber: 102, removedVia: 'organiser', removedBy: 'organiser Påhittad' }
			]);
			expect(page.mayDelete).toBe(false);
			expect((await removed('owner')).mayDelete).toBe(true);
		});

		it('restores a patrol and a member, and doing it twice does no harm', async () => {
			const { id } = await create('Ekorrarna');
			const { id: other } = await create('Vargarna', [scout('Cleo', true), scout('Dan')]);
			await update(other, { members: [scout('Cleo', true)] });
			await remove(id);
			const dan = await memberId('Dan');
			expect(await act('organiser', 'restorePatrol', ['id', id])).toMatchObject({ removal: { tone: 'ok', text: expect.stringContaining('101 Ekorrarna') } });
			expect(await act('organiser', 'restoreMembers', ['id', dan])).toMatchObject({ removal: { tone: 'ok', text: expect.stringContaining('Dan Påhittad') } });
			const after = await state();
			expect(after.patrols.every((x) => !x.removedAt) && after.members.every(({ m }) => !m.removedAt)).toBe(true);
			expect(await act('owner', 'restorePatrol', ['id', id])).toMatchObject({ removal: { tone: 'ok', text: expect.stringContaining('redan') } });
			expect(await act('owner', 'restoreMembers', ['id', dan])).toMatchObject({ removal: { tone: 'ok', text: expect.stringContaining('redan') } });
			expect(await state()).toEqual(after);
		});

		it('warns before a full competition gets one patrol more, and lets the organiser go on', async () => {
			const { id } = await create('Ekorrarna');
			await remove(id);
			await create('Vargarna');
			await db.update(schema.competition).set({ maxPatrols: 1 }).where(eq(schema.competition.id, comp.id));
			const asked = await act('organiser', 'restorePatrol', ['id', id]);
			expect(asked).toMatchObject({ status: 409, data: { removal: { tone: 'warn', full: id, text: expect.stringContaining('full') } } });
			expect((await removed()).patrols).toHaveLength(1);
			expect(await act('organiser', 'restorePatrol', ['id', id], ['anyway', '1'])).toMatchObject({
				removal: { tone: 'warn', text: expect.stringContaining('fler patruller än gränsen på 1') }
			});
			expect((await removed()).patrols).toHaveLength(0);
		});

		it('makes acknowledged conflict alarms sound again, but only when a patrol came back', async () => {
			const { acknowledgeAlarm, acknowledged } = await import('#lib/server/alarmAcks.ts');
			const { id } = await create('Ekorrarna');
			await remove(id);
			await create('Vargarna');
			await db.update(schema.competition).set({ maxPatrols: 1 }).where(eq(schema.competition.id, comp.id));
			acknowledgeAlarm(comp.id, 'conflict:x');
			acknowledgeAlarm(comp.id, 'offline:x');
			const both = ['conflict:x', 'offline:x'];
			await act('organiser', 'restorePatrol', ['id', id]); // asked about the full competition
			await act('organiser', 'restorePatrol', ['id', randomUUID()]);
			expect([...acknowledged(comp.id)]).toEqual(both);
			await act('organiser', 'restorePatrol', ['id', id], ['anyway', '1']);
			expect([...acknowledged(comp.id)]).toEqual(['offline:x']);
			acknowledgeAlarm(comp.id, 'conflict:x');
			await act('organiser', 'restorePatrol', ['id', id]);
			expect([...acknowledged(comp.id)].sort()).toEqual(both);
		});

		it('says so when the patrol already has 12 members', async () => {
			const twelve = Array.from({ length: 12 }, (_, i) => scout(`Scout ${i + 1}`, i === 0));
			const { id } = await create('Ekorrarna', [...twelve.slice(0, 11), scout('Över')]);
			await update(id, { members: twelve });
			const res = await act('organiser', 'restoreMembers', ['id', await memberId('Över')]);
			expect(res).toMatchObject({ status: 409, data: { removal: { tone: 'warn', text: expect.stringMatching(/Över Påhittad.*12 medlemmar/) } } });
		});

		it('says so when a restored member leaves the patrol without a leader', async () => {
			const { id } = await create('Ekorrarna');
			await update(id, { members: [scout('Bo')] });
			const res = await act('organiser', 'restoreMembers', ['id', await memberId('Alva')]);
			expect(res).toMatchObject({ removal: { text: expect.stringContaining('Patrulledare saknas') } });
		});

		it('answers calmly when what was there is gone', async () => {
			for (const [action, id] of [
				['restorePatrol', randomUUID()],
				['restoreMembers', randomUUID()],
				['deletePatrol', randomUUID()],
				['deleteMember', randomUUID()],
				['restorePatrol', 'inget id'],
				['restoreMembers', 'inget id'],
				['deletePatrol', ''],
				['deleteMember', '']
			] as const)
				expect(await act('owner', action, ['id', id]), action).toMatchObject({ status: 409, data: { removal: { tone: 'warn' } } });
		});

		it('deletes permanently, for owners, and the log has no names', async () => {
			const { id } = await create('Ekorrarna');
			const { id: other } = await create('Vargarna', [scout('Cleo', true), scout('Dan')]);
			await update(other, { members: [scout('Cleo', true)] });
			expect(await act('owner', 'deletePatrol', ['id', id])).toMatchObject({ status: 409 }); // not removed
			await remove(id);
			const dan = await memberId('Dan');
			expect(await act('owner', 'deletePatrol', ['id', id])).toMatchObject({ removal: { tone: 'ok' } });
			expect(await act('owner', 'deleteMember', ['id', dan])).toMatchObject({ removal: { tone: 'ok' } });
			const left = await state();
			expect(left.patrols.map((x) => x.name)).toEqual(['Vargarna']);
			expect(left.members.map(({ m }) => m.firstName)).toEqual(['Cleo']);
			const log = await listAudit({ competitionId: comp.id });
			expect(log).toHaveLength(2);
			expect(JSON.stringify(log)).not.toMatch(/Ekorrarna|Alva|Dan/);
			for (const row of log) expect(row.actionText).toContain('permanent');
		});
	});

	describe('who may', () => {
		const VOLUNTEER = { authorization: 'Grant påhittad' };
		it('nobody but owners delete permanently, and only owners and organisers list, remove and restore', async () => {
			const { id } = await create('Ekorrarna');
			const { id: other } = await create('Vargarna', [scout('Cleo', true), scout('Dan')]);
			await update(other, { members: [scout('Cleo', true)] });
			await remove(id);
			const dan = await memberId('Dan');
			const before = await state();
			const REFUSED = { hq: 403, outsider: 403, nobody: 303 } as const; // 303: to the login page
			for (const [who, status] of Object.entries(REFUSED) as [keyof typeof REFUSED, number][]) {
				expect(await removed(who), who).toMatchObject({ status });
				expect(await removeByForm(who, 102), who).toMatchObject({ status });
				for (const page of [removedPage, listPage, editPage])
					for (const [action, member] of [
						['restorePatrol', id],
						['restoreMembers', dan]
					] as const) {
						const e = event(who, { form: [['id', member]], params: { nr: '102' }, headers: VOLUNTEER });
						if (action in page.actions)
							expect(await answer(() => (page.actions as typeof removedPage.actions)[action](e)), `${who} ${action}`).toMatchObject({ status });
					}
			}
			for (const [who, status] of Object.entries({ ...REFUSED, organiser: 403, admin: 403 }) as [Who, number][]) {
				expect(await act(who, 'deletePatrol', ['id', id]), who).toMatchObject({ status });
				expect(await act(who, 'deleteMember', ['id', dan]), who).toMatchObject({ status });
			}
			expect(await state()).toEqual(before);
		});

		it('and no page but Borttagna can delete permanently', () => {
			for (const page of [listPage, editPage]) expect(Object.keys(page.actions)).not.toEqual(expect.arrayContaining([expect.stringMatching(/^delete./)]));
		});

		it('nobody changes another competition through their own', async () => {
			const { id } = await create('Ekorrarna');
			await remove(id);
			const theirs = comp;
			[comp] = await db
				.insert(schema.competition)
				.values({ slug: `removedpages-own-${run}`, name: 'Egen', startDate: '2099-05-15', endDate: '2099-05-15', status: 'live', patrolCodeKey: 'k' })
				.returning();
			comps.push(comp.id);
			await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: users.outsider, role: 'owner' });
			const [alva] = await db.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, id));
			for (const [action, what] of [
				['restorePatrol', id],
				['deletePatrol', id],
				['restoreMembers', alva.id],
				['deleteMember', alva.id]
			] as const)
				expect(await act('outsider', action, ['id', what]), action).toMatchObject({ status: 409 });
			comp = theirs;
			expect((await removed()).patrols[0].members).toHaveLength(2);
		});
	});

	describe('right after a removal', () => {
		it('the patrol list offers to undo it, with everything back', async () => {
			await create('Ekorrarna');
			const before = await state();
			const after = search(await removeByForm('organiser', 101));
			const page = await list('organiser', after);
			expect(page.patrols).toEqual([]);
			expect(page.undo).toMatchObject({ kind: 'patrol', number: 101, name: 'Ekorrarna' });
			expect(await answer(() => listPage.actions.restorePatrol(event('organiser', { form: [['id', page.undo.ids[0]]] })))).toMatchObject({
				removal: { tone: 'ok' }
			});
			expect(await state()).toEqual(before);
			expect((await list('organiser', after)).undo).toBeNull();
		});

		it('members removed in the form can be brought back together', async () => {
			await create('Ekorrarna', [scout('Alva', true), scout('Bo'), scout('Cleo')]);
			const page = await list('organiser', search(await saveForm('organiser', 101, ['Alva'])));
			expect(page.undo).toMatchObject({ kind: 'members', number: 101, name: 'Ekorrarna', members: ['Bo Påhittad', 'Cleo Påhittad'] });
			const form = page.undo.ids.map((id: string): [string, string] => ['id', id]);
			expect(await answer(() => listPage.actions.restoreMembers(event('organiser', { form })))).toMatchObject({ removal: { tone: 'ok' } });
			expect((await state()).members.every(({ m }) => !m.removedAt)).toBe(true);
			// Nothing removed: nothing to undo.
			expect((await list('organiser', search(await saveForm('organiser', 101, ['Alva', 'Bo', 'Cleo'])))).undo).toBeNull();
		});

		it('the hq role may remove a member in the form, but is only told who can undo it', async () => {
			await create('Ekorrarna');
			const page = await list('hq', search(await saveForm('hq', 101, ['Alva'])));
			expect(page.undo).toEqual({ kind: 'told', count: 1 });
			expect(page.mayRestore).toBe(false);
		});

		it('says nothing about an id that is made up, or that somebody else has restored', async () => {
			const { id } = await create('Ekorrarna');
			for (const q of [`?removed=${id}`, `?removed=${randomUUID()}`, '?removed=x', `?saved=101&members=${await memberId('Bo')},x`])
				expect((await list('organiser', q)).undo, q).toBeNull();
		});
	});

	describe("the patrol's form", () => {
		it('lists its removed members with restore, for those who may', async () => {
			const { id } = await create('Ekorrarna');
			await create('Vargarna', [scout('Cleo', true), scout('Dan')]);
			await update(id, { members: [scout('Alva', true)] });
			expect((await edit('organiser', 101)).removedMembers).toMatchObject([{ firstName: 'Bo', removedVia: 'organiser' }]);
			expect((await edit('organiser', 102)).removedMembers).toEqual([]);
			const forHq = await edit('hq', 101);
			expect(forHq).toMatchObject({ removedMembers: [], mayRestore: false });
			const e = event('organiser', { params: { nr: '101' }, form: [['id', await memberId('Bo')]] });
			expect(await answer(() => editPage.actions.restoreMembers(e))).toMatchObject({ removal: { tone: 'ok' } });
			expect((await edit('organiser', 101)).patrol.members).toHaveLength(2);
		});

		it('of a removed patrol says where to find it, also when saving', async () => {
			const { id } = await create('Ekorrarna');
			await remove(id);
			for (const res of [await edit('organiser', 101), await removeByForm('organiser', 101)])
				expect(res).toMatchObject({ status: 404, body: { message: expect.stringContaining('Borttagna') } });
			expect((await edit('organiser', 999)).body.message).toBe('Patrullen finns inte');
			const { savePatrol } = await import('../patrolForm.server.ts');
			const form = new FormData();
			for (const [k, v] of Object.entries({ name: 'Ny', number: '101', status: 'registered' })) form.set(k, v);
			expect(await answer(() => savePatrol(withoutAccount(comp.id), id, form))).toMatchObject({
				status: 404,
				body: { message: expect.stringContaining('Borttagna') }
			});
		});
	});

	it('the number on a paper protocol: says that the patrol is removed, without its name', async () => {
		const { id } = await create('Ekorrarna');
		const type = (who: Who, nr: string) => answer(() => paperPage.actions.go(event(who, { form: [['nr', nr]] })));
		expect(await type('hq', '101')).toMatchObject({ status: 303, location: `/admin/${comp.slug}/patrol/101` });
		await remove(id);
		expect(await type('organiser', '101')).toEqual({ message: 'Patrull 101 är borttagen.', removed: { mayRestore: true } });
		expect(await type('hq', '101')).toEqual({ message: 'Patrull 101 är borttagen.', removed: { mayRestore: false } });
		expect(await type('hq', '999')).toMatchObject({ status: 303 });
	});

	describe("the contact's pages", () => {
		const register = async () => {
			const made = await registerPatrol(comp.id, {
				patrolName: 'Ekorrarna',
				troop: 'Testkåren',
				trackId,
				members: [scout('Alva', true)],
				contactIsLeader: true,
				contactName: '',
				contactPhone: '070-1',
				contactEmail: 'kontakt@example.org'
			});
			if (!made.ok) throw new Error(made.reason);
			return { ...made, id: (await state()).patrols[0].id };
		};
		const form: [string, string][] = [
			['memberId', ''],
			['firstName', 'Alva'],
			['lastName', 'Påhittad'],
			['leader', '0'],
			['contactIsLeader', 'on'],
			['contactPhone', '070-123 45 67'],
			['contactEmail', 'kontakt@example.org']
		];

		it('saving while the patrol is being removed answers that it is removed', async () => {
			const { id, manageToken } = await register();
			const params = { token: manageToken };
			let saving!: Promise<unknown>;
			await inCompetition(withoutAccount(comp.id), async (c) => {
				await p.removePatrol(c, id, by());
				// The page still finds the patrol, and then has to wait for the removal.
				saving = answer(() => managePage.actions.save(event('nobody', { params, form })));
				await new Promise((r) => setTimeout(r, 400));
			});
			const res = await saving;
			expect(res).toMatchObject({ status: 410, body: { message: expect.stringContaining('borttagen') } });
			expect(JSON.stringify(res)).not.toMatch(/Ekorrarna|Alva/);
			expect((await state()).patrols[0].contactPhone).toBe('070-1');
		});

		it('the answer for a removed patrol is not kept by the browser, since the link works again after a restore', async () => {
			const { id, manageToken, followToken } = await register();
			await remove(id);
			for (const [page, token] of [
				[managePage, manageToken],
				[followPage, followToken]
			] as const) {
				const e = event('nobody', { params: { token } });
				expect(await answer(() => page.load(e))).toMatchObject({ status: 410 });
				expect(e.headers['cache-control']).toContain('no-store');
			}
		});
	});
});
