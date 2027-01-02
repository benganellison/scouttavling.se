/**
 * Integration test against the dev/CI database: a site admin adds an organisation outside Scoutnet and its first
 * representative, through the pages. All data is invented and removed afterwards (audit rows stay: append-only).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('organisations outside Scoutnet (database)', async () => {
	const { randomInt } = await import('node:crypto');
	const { eq, inArray, sql } = await import('drizzle-orm');
	const { db, schema } = await import('./db/index.ts');
	const { listAudit } = await import('./audit.ts');
	const { upsertUser } = await import('./auth.ts');
	const { userFromClaims } = await import('./scoutid.ts');
	const { ownerChoices } = await import('./owningOrganisation.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { inventedOrgNo } = await import('./testing/inventedOrgNo.ts');
	const { whereStored } = await import('./testing/whereStored.ts');
	const { BUSY } = await import('./inCompetition.ts');
	const { inTurn } = await import('./testing/atOnce.ts');
	const { waitForAccount } = await import('./right.ts');
	const list = await import('../../routes/site-admin/o/+page.server.ts');
	const one = await import('../../routes/site-admin/o/[id]/+page.server.ts');
	const log = await import('../../routes/site-admin/audit/+page.server.ts');

	const made = { memberNos: [] as string[], orgNos: [] as string[] };
	/** Nobody's yet: 8 digits, which real ones don't have. */
	const newMemberNo = () => {
		const no = `9${String(randomInt(1e7)).padStart(7, '0')}`;
		made.memberNos.push(no);
		return no;
	};
	const newOrgNo = () => {
		const no = inventedOrgNo();
		made.orgNos.push(no);
		return no;
	};
	/** Logs in through ScoutID, as far as the app sees it. */
	const logIn = (memberNo: string, name: string) => upsertUser(userFromClaims({ scoutnet_member_no: memberNo, name })!);

	let admin = '';
	beforeAll(async () => {
		admin = (await logIn(newMemberNo(), 'Admin Påhittad')).id;
		await db.insert(schema.siteAdmin).values({ userId: admin, grantedBy: 'cli:test', reason: 'Test' });
	});
	afterAll(async () => {
		if (made.orgNos.length) await db.delete(schema.organisation).where(inArray(schema.organisation.orgNo, made.orgNos));
		await db.delete(schema.appUser).where(inArray(schema.appUser.memberNo, made.memberNos));
	});

	// eslint-disable-next-line @typescript-eslint/no-explicit-any -- what the app would log
	const logged: any[] = [];
	beforeEach(() => {
		logged.length = 0;
		for (const m of ['error', 'warn', 'info', 'log'] as const) vi.spyOn(console, m).mockImplementation((...a) => void logged.push(a));
		return () => vi.restoreAllMocks();
	});

	const REASON = 'Styrelsen mejlade och bad om det';
	type Form = { name: string; orgNo: string; memberNo: string; reason: string };
	const filled = (f: Partial<Form> = {}): Form => ({
		name: 'Påhittade samarbetet',
		orgNo: f.orgNo ?? newOrgNo(),
		memberNo: f.memberNo ?? newMemberNo(),
		reason: REASON,
		...f
	});
	const send = (form: Form, who: { userId: string | null; siteAdmin: boolean } = { userId: admin, siteAdmin: true }) =>
		list.actions.add(pageEvent({ slug: '', ...who, form }));
	/** Adds it, and gives the id from the address that the site admin is sent to. */
	async function add(form: Form): Promise<string> {
		const to = await send(form).then(
			(r) => Promise.reject(new Error(`Refused: ${JSON.stringify(r)}`)),
			(e) => e
		);
		expect(to).toMatchObject({ status: 303, location: expect.stringMatching(/^\/site-admin\/o\/[0-9a-f-]{36}$/) });
		return to.location.split('/').pop();
	}
	const page = async (id: string) => {
		const d = await one.load(pageEvent({ slug: '', userId: admin, siteAdmin: true, params: { id } }));
		if (!d) throw new Error('no data');
		return d;
	};
	const row = (orgNo: string) => db.select().from(schema.organisation).where(eq(schema.organisation.orgNo, orgNo));

	describe('adding', () => {
		it('saves the organisation and its first representative, and shows both', async () => {
			const form = filled({ name: '  Påhittade   samarbetet ' });
			const id = await add(form);
			const d = await page(id);
			expect(d.organisation).toMatchObject({ id, name: 'Påhittade samarbetet', orgNo: form.orgNo });
			expect(d.representatives).toEqual([
				{ id: expect.any(String), memberNo: form.memberNo, name: null, suspended: false, addedBy: 'Admin Påhittad', addedAt: expect.any(Date) }
			]);
			const l = await list.load(pageEvent({ slug: '', userId: admin, siteAdmin: true }));
			expect(l!.organisations).toContainEqual(expect.objectContaining({ id, name: 'Påhittade samarbetet', orgNo: form.orgNo }));
		});

		it('shows the name once somebody has logged in with the number', async () => {
			const memberNo = newMemberNo();
			const id = await add(filled({ memberNo: ` ${memberNo.slice(0, 4)}\u00a0${memberNo.slice(4)} ` }));
			expect((await page(id)).representatives[0].name).toBeNull();
			await logIn(memberNo, 'Kim Påhittad');
			expect((await page(id)).representatives[0]).toMatchObject({ memberNo, name: 'Kim Påhittad' });
		});

		it('finds the account also when the number begins with a zero', async () => {
			const memberNo = `0${newMemberNo()}`;
			made.memberNos.push(memberNo);
			const id = await add(filled({ memberNo }));
			await logIn(memberNo, 'Noll Påhittad');
			expect((await page(id)).representatives[0]).toMatchObject({ memberNo, name: 'Noll Påhittad' });
		});

		it('can be chosen by its representative', async () => {
			const memberNo = newMemberNo();
			const u = await logIn(memberNo, 'Robin Påhittad');
			const id = await add(filled({ memberNo }));
			expect((await ownerChoices(db, u.id)).map((c) => c.key)).toEqual([`organisation:${id}`]);
		});
	});

	describe('refused', () => {
		/** Refused at these fields, and nothing of it is left anywhere. */
		async function refused(form: Form, ...fields: (keyof Form)[]) {
			const before = await db.$count(schema.auditLog, eq(schema.auditLog.actorUserId, admin));
			const r = await send(form);
			expect(r, JSON.stringify(form)).toMatchObject({ status: 400 });
			expect(Object.keys((r as { data: { errors: object } }).data.errors).sort()).toEqual([...fields].sort());
			expect(await db.$count(schema.auditLog, eq(schema.auditLog.actorUserId, admin))).toBe(before);
			expect(logged).toEqual([]);
			return r as { data: { errors: Record<string, string>; values: Form } };
		}

		it('organisation numbers that can’t be one', async () => {
			const memberNo = newMemberNo();
			for (const orgNo of ['', '449900-001', '449900-0019', '811500-0013', '16449900-0018']) {
				const r = await refused(filled({ orgNo, memberNo }), 'orgNo');
				if (orgNo) expect(r.data.errors.orgNo).not.toContain(orgNo);
			}
			expect(await whereStored(db, memberNo)).toEqual([]);
		});

		it('member numbers in another form than at login, or like a personnummer', async () => {
			const orgNo = newOrgNo();
			for (const memberNo of ['', '12', 'a@b.se', '1234567890123']) await refused(filled({ orgNo, memberNo }), 'memberNo');
			// The right check digit is 9, so this is nobody's.
			const personnummer = `100512123${randomInt(9)}`;
			const r = await refused(filled({ orgNo, memberNo: personnummer }), 'memberNo');
			expect(JSON.stringify(r)).not.toContain(personnummer);
			expect(await whereStored(db, personnummer)).toEqual([]);
			expect(await row(orgNo)).toEqual([]);
		});

		it('a missing name or reason, all at once', async () => {
			await refused({ name: ' ', orgNo: '', memberNo: '', reason: 'kort' }, 'name', 'orgNo', 'memberNo', 'reason');
		});

		it('a name or a reason with a member number in it, since those are kept', async () => {
			const form = filled();
			const spaced = form.memberNo.replace(/(\d{3})(?=\d)/g, '$1 ');
			for (const [no, what] of [
				[form.memberNo, 'ett medlemsnummer'],
				[spaced, 'ett medlemsnummer'],
				['100512-1234', 'personnummer'],
				['3000009', 'sex siffror eller fler i rad']
			]) {
				const reason = await refused({ ...form, reason: `Styrelsen föreslog ${no}` }, 'reason');
				const name = await refused({ ...form, name: `Samarbetet ${no}` }, 'name');
				for (const text of [reason.data.errors.reason, name.data.errors.name]) {
					expect(text).toContain(what);
					expect(text).not.toContain(no);
				}
			}
			// Also when the number is refused in its own field.
			await refused({ ...form, memberNo: '100512-1234', reason: 'Personen är 100512-1234' }, 'memberNo', 'reason');
			expect(await whereStored(db, form.memberNo)).toEqual([]);
		});

		it('characters that the database can’t store', async () => {
			await refused(filled({ name: 'Sam\0arbetet' }), 'name');
			await refused(filled({ reason: `${REASON}\0` }), 'reason');
		});

		it('a name with characters that can’t be seen, or that turn the text round', async () => {
			for (const name of ['\u200b\u200b', 'Sam\u200barbetet', '\u202eSamarbetet', 'Sam\u00adarbetet']) await refused(filled({ name }), 'name');
		});

		it('a number that is already there, with or without a hyphen', async () => {
			const orgNo = newOrgNo();
			const id = await add(filled({ orgNo }));
			for (const again of [orgNo, `${orgNo.slice(0, 6)}-${orgNo.slice(6)}`]) {
				const form = filled({ orgNo: again, name: 'En annan' });
				expect((await refused(form, 'orgNo')).data.errors.orgNo).toContain('redan');
				expect(await whereStored(db, form.memberNo)).toEqual([]);
			}
			expect((await page(id)).organisation.name).toBe('Påhittade samarbetet');
		});
	});

	it('says that many are saving when it has to wait too long for somebody who adds the same number', async () => {
		const form = filled();
		await db.transaction(async (tx) => {
			await tx.insert(schema.organisation).values({ name: 'Påhittad', orgNo: form.orgNo });
			await expect(send(form)).rejects.toMatchObject({ status: 503, body: { message: BUSY } });
		});
		expect(logged).toEqual([]);
	}, 20_000);

	it('two site admins adding the same number at the same moment: one is refused', async () => {
		const orgNo = newOrgNo();
		const [a, b] = [filled({ orgNo }), filled({ orgNo: `${orgNo.slice(0, 6)}-${orgNo.slice(6)}` })];
		// Both wait for the same number, which then turns out not to be added.
		const [first, second] = await inTurn(
			(tx) => tx.execute(sql`lock table organisation in share mode`),
			() => send(a),
			() => send(b)
		);
		const ends = [first, second];
		expect(ends.filter((e) => e.status === 'rejected').map((e) => (e as PromiseRejectedResult).reason)).toEqual([expect.objectContaining({ status: 303 })]);
		expect(ends.filter((e) => e.status === 'fulfilled').map((e) => e.value)).toEqual([
			expect.objectContaining({ status: 400, data: expect.objectContaining({ errors: { orgNo: expect.stringContaining('redan') } }) })
		]);
		const [o] = await row(orgNo);
		expect((await page(o.id)).representatives).toHaveLength(1);
	});

	it('a site admin who waits for their turn doesn’t keep another one from adding the same number', async () => {
		const other = (await logIn(newMemberNo(), 'Admin Påhittad den andra')).id;
		await db.insert(schema.siteAdmin).values({ userId: other, grantedBy: 'cli:test', reason: 'Test' });
		const orgNo = newOrgNo();
		const results = await inTurn(
			(tx) => waitForAccount(tx, other, 'alone'),
			() => send(filled({ orgNo }), { userId: other, siteAdmin: true }),
			() => send(filled({ orgNo }))
		);
		expect(results).toMatchObject([
			{ status: 'fulfilled', value: { status: 400, data: { errors: { orgNo: expect.stringContaining('redan') } } } },
			{ status: 'rejected', reason: { status: 303 } }
		]);
	});

	describe('the audit log', () => {
		it('says who added what and why, with the names looked up when it is read', async () => {
			const form = filled();
			const id = await add(form);
			const [before] = await listAudit({ organisationId: id });
			expect(before).toMatchObject({
				actorName: 'Admin Påhittad',
				actorKind: 'site_admin',
				action: 'organisation.add',
				actionText: 'Lade till en organisation med företrädare',
				targetName: 'Påhittade samarbetet',
				organisation: { id, name: 'Påhittade samarbetet' },
				reason: REASON,
				subjectName: 'någon som inte har loggat in'
			});
			await logIn(form.memberNo, 'Alex Påhittad');
			await db.update(schema.organisation).set({ name: 'Nya namnet' }).where(eq(schema.organisation.id, id));
			const [after] = await listAudit({ organisationId: id });
			expect(after).toMatchObject({ targetName: 'Nya namnet', subjectName: 'Alex Påhittad' });
			expect((await page(id)).audit).toHaveLength(1);
		});

		it('holds no number, and only the representative’s row does', async () => {
			const form = filled();
			await add(form);
			expect(await whereStored(db, form.memberNo)).toEqual(['organisation_representative.member_no']);
			const known = newMemberNo();
			await logIn(known, 'Charlie Påhittad');
			await add(filled({ memberNo: known }));
			expect(await whereStored(db, known)).toEqual(['app_user.member_no', 'organisation_representative.member_no']);
			expect(logged).toEqual([]);
		});

		it('can be filtered on organisations', async () => {
			const id = await add(filled());
			const d = await log.load(pageEvent({ slug: '', userId: admin, siteAdmin: true, search: '?action=organisation.' }));
			expect(d!.groups).toHaveProperty(['organisation.']);
			expect(d!.rows.map((r) => r.organisation?.id)).toContain(id);
			expect(d!.rows.every((r) => r.targetType === 'organisation')).toBe(true);
		});

		it('still makes sense when the organisation is gone', async () => {
			const form = filled();
			const id = await add(form);
			await db.delete(schema.organisation).where(eq(schema.organisation.id, id));
			expect((await listAudit({ organisationId: id }))[0]).toMatchObject({
				targetName: 'Borttagen organisation',
				organisation: null,
				subjectName: 'Borttagen företrädare'
			});
		});
	});

	it('answers "not found" to everybody but site admins, also for what is sent by hand', async () => {
		const id = await add(filled());
		const form = filled();
		const userId = (await logIn(newMemberNo(), 'Olivia Påhittad')).id;
		for (const who of [
			{ userId: null, siteAdmin: false },
			{ userId, siteAdmin: false }
		]) {
			await expect(send(form, who)).rejects.toMatchObject({ status: 404 });
			await expect((async () => list.load(pageEvent({ slug: '', ...who })))()).rejects.toMatchObject({ status: 404 });
			await expect((async () => one.load(pageEvent({ slug: '', ...who, params: { id } })))()).rejects.toMatchObject({ status: 404 });
		}
		expect(await row(form.orgNo)).toEqual([]);
	});

	it('answers "not found" for an address without an organisation, without asking the database about it', async () => {
		for (const id of ['3000001', crypto.randomUUID()]) await expect(page(id)).rejects.toMatchObject({ status: 404 });
		expect(logged).toEqual([]);
	});
});
