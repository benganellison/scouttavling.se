/**
 * Integration test against the dev/CI database: HQ's pages for station leads (kontrollansvariga). Who
 * may do what on the invites page, the printed signs and code sheets, and how a lead's deeds read in the history.
 * All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('pages for station leads (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { and, eq } = await import('drizzle-orm');
	const { randomBytes } = await import('node:crypto');
	const { redeemInvite } = await import('./field/join.ts');
	const { generateDeviceKey } = await import('#lib/field/protocol.ts');
	const { correctScore, decideConflict, listConflicts, submitReport } = await import('./reports.ts');
	const { activeInvites, decryptSecret, rotateInvite } = await import('./invites.ts');
	const { listAudit } = await import('./audit.ts');
	const { loadFeed } = await import('./dashboard.ts');
	const invites = await import('../../routes/admin/[slug]/invites/+page.server.ts');
	const printLeads = await import('../../routes/admin/[slug]/print/leads/+page.server.ts');
	const printVolunteers = await import('../../routes/admin/[slug]/print/volunteers/+page.server.ts');
	const signs = await import('../../routes/admin/[slug]/print/signs/+page.server.ts');
	const patrolPage = await import('../../routes/admin/[slug]/patrol/[nr]/+page.server.ts');
	const conflictsPage = await import('../../routes/admin/[slug]/conflicts/+page.server.ts');
	const livePage = await import('../../routes/admin/[slug]/live/+page.server.ts');

	const run = randomBytes(4).toString('hex');
	const slug = `leadpages-${run}`;
	type Role = 'owner' | 'organiser' | 'hq' | 'admin';
	const users = {} as Record<Role, string>;
	let comp: typeof schema.competition.$inferSelect;
	let s1: string, s2: string, itemId: string, patrolId: string;
	let anna: string, erik: string, lea: string;

	/** What SvelteKit gives a page's load and actions, as far as these use it. */
	function event(who: Role, search = '', form?: Record<string, string>, params: Record<string, string> = {}) {
		const url = new URL(`http://localhost/admin/${slug}${search}`);
		const body = form && new URLSearchParams(form);
		return {
			url,
			params: { slug, ...params },
			request: new Request(url, body ? { method: 'POST', body } : {}),
			locals: { user: { id: users[who], name: who, siteAdmin: who === 'admin' } },
			depends: () => {}
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- one stand-in for every route's own event type
		} as any;
	}
	const load = (who: Role, search = '') => invites.load(event(who, search));
	const setRole = (who: Role, device: string, lead: boolean) => invites.actions.lead(event(who, '', { device, lead: lead ? '1' : '0' }));
	const isLead = async (id: string) => (await db.select().from(schema.device).where(eq(schema.device.id, id)))[0].isLead;
	const secretOf = async (lead: boolean) => {
		const inv = (await activeInvites(comp.id, { lead })).get(s1)!;
		return (await decryptSecret(comp.patrolCodeKey, inv.secretEnc))!;
	};
	const join = async (secret: string, displayName: string) =>
		(await redeemInvite({ secret, displayName, publicJwk: (await generateDeviceKey()).publicJwk })).deviceId;

	beforeAll(async () => {
		for (const who of ['owner', 'organiser', 'hq', 'admin'] as const) {
			const [u] = await db
				.insert(schema.appUser)
				.values({ memberNo: `t-lp-${who}-${run}`, name: `${who} Påhittad` })
				.returning();
			users[who] = u.id;
		}
		[comp] = await db
			.insert(schema.competition)
			.values({ slug, name: 'Sidtest', startDate: '2099-05-15', endDate: '2099-05-15', status: 'live', patrolCodeKey: 'k', createdBy: users.owner })
			.returning();
		await db
			.insert(schema.competitionMember)
			.values((['owner', 'organiser', 'hq'] as const).map((role) => ({ competitionId: comp.id, userId: users[role], role })));
		await db.insert(schema.siteAdmin).values({ userId: users.admin, grantedBy: 'test', reason: 'Testar tillfällig åtkomst' });
		await db.insert(schema.siteAdminAccess).values({
			userId: users.admin,
			competitionId: comp.id,
			role: 'organiser',
			reason: 'Hjälper till på plats',
			expiresAt: new Date(Date.now() + 3600_000)
		});
		const st = await db
			.insert(schema.station)
			.values([1, 2].map((n) => ({ competitionId: comp.id, sort: n, name: `Kontroll ${n}` })))
			.returning();
		[s1, s2] = st.sort((a, b) => a.sort - b.sort).map((s) => s.id);
		[{ id: itemId }] = await db
			.insert(schema.scoreItem)
			.values({ stationId: s1, sort: 1, name: 'Knopar', mode: 'RANGE', min: 0, max: 20, styleEnabled: false })
			.returning();
		[{ id: patrolId }] = await db
			.insert(schema.patrolWithRemoved)
			.values({ competitionId: comp.id, number: 7, name: 'Testarna', status: 'active' })
			.returning();
		await db.transaction(async (tx) => {
			await rotateInvite(tx, comp, s1);
			await rotateInvite(tx, comp, s1, { lead: true });
		});
		[anna, erik] = [await join(await secretOf(false), 'Anna'), await join(await secretOf(false), 'Erik')];
		lea = await join(await secretOf(true), 'Lea');
	});

	afterAll(async () => {
		if (comp) await db.delete(schema.competition).where(eq(schema.competition.id, comp.id));
		for (const id of Object.values(users)) await db.delete(schema.appUser).where(eq(schema.appUser.id, id));
	});

	it('HQ gives and removes the role, but neither replaces codes nor disconnects phones', async () => {
		expect(await setRole('hq', anna, true)).toMatchObject({ phoneMessage: expect.stringContaining('Anna är nu kontrollansvarig'), codeStillWorks: false });
		expect(await isLead(anna)).toBe(true);
		// Anna joined with the ordinary code, Lea with the leads': only then does a code that makes leads remain.
		expect(await setRole('hq', anna, false)).toMatchObject({ codeStillWorks: false });
		expect(await setRole('hq', lea, false)).toMatchObject({ phoneMessage: expect.stringContaining('inte längre'), codeStillWorks: true });
		expect([await isLead(anna), await isLead(lea)]).toEqual([false, false]);
		await setRole('hq', lea, true);

		for (const lead of ['0', '1']) await expect(invites.actions.rotate(event('hq', '', { target: s1, lead }))).rejects.toMatchObject({ status: 403 });
		await expect(invites.actions.disconnect(event('hq', '', { device: anna }))).rejects.toMatchObject({ status: 403 });
		for (const page of [printLeads, printVolunteers]) await expect(page.actions.createMissing(event('hq', '', {}))).rejects.toMatchObject({ status: 403 });
		expect((await load('hq')).canManage).toBe(false);
		for (const who of ['owner', 'organiser', 'admin'] as const) expect((await load(who)).canManage).toBe(true);
	});

	it('a site admin’s change is logged as theirs, with the reason', async () => {
		await setRole('admin', erik, true);
		await setRole('organiser', erik, false);
		const log = (await listAudit({ competitionId: comp.id, action: 'lead.' })).filter((r) => r.subjectName === 'Erik');
		expect(log.map((r) => [r.actionText, r.actorKind, r.reason])).toEqual([
			['Tog bort rollen kontrollansvarig', 'user', null],
			['Gjorde till kontrollansvarig', 'site_admin', 'Hjälper till på plats']
		]);
	});

	it('refuses what is no phone here, and a lead’s code for the desk', async () => {
		expect(await setRole('hq', 'nej', true)).toMatchObject({ status: 400 });
		expect(await setRole('hq', crypto.randomUUID(), true)).toMatchObject({ status: 404 });
		expect(await invites.actions.rotate(event('owner', '', { target: 'startfinish', lead: '1' }))).toMatchObject({ status: 400 });
	});

	it('shows one code at a time, and says which code each phone came with', async () => {
		const [ordinary, leads] = [await load('hq', `?s=${s1}`), await load('hq', `?s=${s1}&kod=lead`)];
		expect(ordinary.selected).toMatchObject({ lead: false, link: `http://localhost/j/${await secretOf(false)}` });
		expect(leads.selected).toMatchObject({ lead: true, link: `http://localhost/j/${await secretOf(true)}` });
		expect((await load('hq', '?s=startfinish&kod=lead')).selected.lead).toBe(false);
		expect(leads.phones.map((p) => [p.name, p.isLead, p.leadCode]).sort()).toEqual([
			['Anna', false, false],
			['Erik', false, false],
			['Lea', true, true]
		]);
		expect(leads.rows[0]).toMatchObject({ status: 'joined', devices: expect.arrayContaining(['Anna', 'Lea (kontrollansvarig)']) });
	});

	it('prints the leads’ codes on pages of their own', async () => {
		const secret = await secretOf(true);
		const { qrSvg } = await import('./invites.ts');
		const leadQr = await qrSvg(`http://localhost/j/${secret}`, { margin: 0 });
		const sheets = await printLeads.load(event('hq'));
		expect(sheets).toMatchObject({ sheets: [{ id: s1, qr: leadQr }], missing: 1, canManage: false });
		expect((await printLeads.load(event('hq', `?s=${s2}`))).sheets).toEqual([]);
		expect((await printVolunteers.load(event('hq'))).sheets.map((s) => s.qr)).not.toContain(leadQr);

		await printLeads.actions.createMissing(event('owner', '', {}));
		expect((await printLeads.load(event('hq'))).sheets.map((s) => s.id)).toEqual([s1, s2]);
		// The one that existed is the same, and no ordinary code was made.
		expect(await secretOf(true)).toBe(secret);
		expect([...(await activeInvites(comp.id)).keys()]).toEqual([s1]);
	});

	it('prints the volunteers’ codes on pages of their own, and the signs with number and name only', async () => {
		const { qrSvg } = await import('./invites.ts');
		const secret = await secretOf(false);
		const qr = await qrSvg(`http://localhost/j/${secret}`, { margin: 0 });
		const [sheet] = (await printVolunteers.load(event('hq', `?s=${s1}`))).sheets;
		expect(sheet).toEqual({ id: s1, code: 'K1', name: 'Kontroll 1', qr });
		expect(await printVolunteers.load(event('hq'))).toMatchObject({ sheets: [{ id: s1 }], missing: 1, canManage: false });

		const page = await signs.load(event('owner'));
		expect(page.signs).toEqual([
			{ id: s1, code: 'K1', name: 'Kontroll 1' },
			{ id: s2, code: 'K2', name: 'Kontroll 2' }
		]);
		expect(Object.keys(page).sort()).toEqual(['branding', 'competition', 'signs']);
	});

	it('what a lead does reads as a lead’s in the history and the feed', async () => {
		const report = (deviceId: string, value: number) => submitReport({ competitionId: comp.id, patrolId, itemId, deviceId, raw: { value, style: null } });
		const asLea = { kind: 'lead' as const, deviceId: lea };
		const correct = async (value: number | null) => {
			const [s] = await db
				.select()
				.from(schema.score)
				.where(and(eq(schema.score.patrolId, patrolId), eq(schema.score.itemId, itemId)));
			const raw = value === null ? null : { value, style: null };
			expect(await correctScore({ competitionId: comp.id, patrolId, itemId, raw, baseVersion: s.version, by: asLea })).toMatchObject({ result: 'accepted' });
		};
		await report(anna, 8);
		await report(erik, 5);
		// Lea has been in contact since they joined: HQ's pages are calm, and know when to look again.
		await db.update(schema.device).set({ lastSeenAt: new Date() }).where(eq(schema.device.id, lea));
		const page = await conflictsPage.load(event('hq'));
		expect(page.conflicts).toMatchObject([{ wait: 'waiting' }]);
		expect(page.nextCheck!.inMs).toBeGreaterThan(14 * 60_000);
		const dash = await livePage.load(event('hq'));
		expect(dash).toMatchObject({ waitingForLead: 1, nextCheck: { inMs: expect.any(Number) } });
		expect(dash.alarms.filter((a) => a.kind === 'conflict')).toEqual([]);

		const [c] = await listConflicts(comp.id);
		expect(await decideConflict(comp.id, c.id, { use: 'report', deviceId: erik }, c.seen, asLea)).toMatchObject({ ok: true });
		await correct(11);
		await correct(null);
		const { events } = await patrolPage.load(event('hq', '', undefined, { nr: '7' }));
		const texts = events.filter((e) => e.kind !== 'status').map((e) => [e.text, e.reason]);
		for (const t of [
			'konflikt avgjord av Lea (kontrollansvarig)',
			'ändrad av Lea (kontrollansvarig) · var 8 → 5',
			'rättad av Lea (kontrollansvarig) · var 5 → 11',
			'borttagen av Lea (kontrollansvarig) · var 11',
			'rapporterad av Anna · 8'
		])
			expect(texts).toContainEqual([expect.stringContaining(t), null]);
		expect((await loadFeed(comp.id, 4)).map((f) => [f.by, f.state])).toEqual([
			['Lea (kontrollansvarig)', 'removed'],
			['Lea (kontrollansvarig)', 'active'],
			['Lea (kontrollansvarig)', 'active'],
			['Anna', 'active']
		]);
	});

	it('HQ saves the points a lead gave: said to be saved, and shown in the history', async () => {
		const [{ id }] = await db.insert(schema.patrolWithRemoved).values({ competitionId: comp.id, number: 8, name: 'Åttan', status: 'active' }).returning();
		const at = { competitionId: comp.id, patrolId: id, itemId };
		await submitReport({ ...at, deviceId: anna, raw: { value: 8, style: null } });
		await correctScore({ ...at, raw: { value: 6, style: null }, baseVersion: 1, by: { kind: 'lead', deviceId: lea } });
		const save = () => patrolPage.actions.save(event('hq', '', { itemId, value: '6', baseVersion: '2', reason: '' }, { nr: '8' }));
		expect(await save()).toMatchObject({ saved: true, message: 'Ändringen är sparad.' });
		const { events } = await patrolPage.load(event('hq', '', undefined, { nr: '8' }));
		expect(events.map((e) => e.text)).toContainEqual(expect.stringContaining('bekräftad av hq · 6'));
	});

	it('replacing one code leaves the other and its phones, and tells HQ’s page', async () => {
		const ordinary = await secretOf(false);
		expect(await invites.actions.rotate(event('organiser', '', { target: s1, lead: '1' }))).toMatchObject({ rotated: true });
		expect(await secretOf(false)).toBe(ordinary);
		const old = Object.fromEntries((await load('hq', `?s=${s1}`)).phones.map((p) => [p.name, p.oldCode]));
		expect(old).toEqual({ Anna: false, Erik: false, Lea: true });
		expect(await setRole('hq', lea, false)).toMatchObject({ codeStillWorks: false });

		const { latestSeq } = await import('./changes.ts');
		const leads = await secretOf(true);
		const { inviteInfo } = await import('./field/join.ts');
		expect(await inviteInfo(ordinary)).toMatchObject({ station: { id: s1 } });
		const cursor = await latestSeq(comp.id);
		await invites.actions.rotate(event('organiser', '', { target: s1 }));
		expect(await secretOf(true)).toBe(leads);
		// Papers with the old code are no use any more, and new ones have the new code.
		expect(await inviteInfo(ordinary)).toBeNull();
		await expect(join(ordinary, 'Sen')).rejects.toMatchObject({ status: 404 });
		const { qrSvg } = await import('./invites.ts');
		const fresh = await qrSvg(`http://localhost/j/${await secretOf(false)}`, { margin: 0 });
		expect((await printVolunteers.load(event('hq', `?s=${s1}`))).sheets.map((s) => s.qr)).toEqual([fresh]);
		expect(await latestSeq(comp.id)).toBeGreaterThan(cursor);
	});

	it('creating the missing codes: two at once make one code each, and a lead who is deciding is not in the way', async () => {
		const leadCodes = () =>
			db
				.select()
				.from(schema.invite)
				.where(and(eq(schema.invite.competitionId, comp.id), eq(schema.invite.lead, true)))
				.orderBy(schema.invite.createdAt);
		const create = () => printLeads.actions.createMissing(event('owner', '', {}));
		const active = async () => (await leadCodes()).filter((i) => !i.revokedAt);
		await db
			.update(schema.invite)
			.set({ revokedAt: new Date() })
			.where(and(eq(schema.invite.competitionId, comp.id), eq(schema.invite.lead, true)));
		const before = (await leadCodes()).length;
		await Promise.all([create(), create()]);
		expect([(await active()).map((i) => i.stationId).sort(), (await leadCodes()).length]).toEqual([[s1, s2].sort(), before + 2]);

		// Also when the competition has no codes at all.
		const { createMissingLeadInvites } = await import('./invites.ts');
		const [bare] = await db
			.insert(schema.competition)
			.values({ ...comp, id: undefined, slug: `${comp.slug}-bare` })
			.returning();
		try {
			const [st] = await db.insert(schema.station).values({ competitionId: bare.id, name: 'Knopar', sort: 1 }).returning();
			await Promise.all([1, 2, 3].map(() => createMissingLeadInvites(bare, [st.id])));
			expect(await db.select().from(schema.invite).where(eq(schema.invite.competitionId, bare.id))).toHaveLength(1);
		} finally {
			await db.delete(schema.competition).where(eq(schema.competition.id, bare.id));
		}

		// Codes that can't be shown any more are replaced. The lead holds the last one's and then wants change_seq.
		const { recordChange } = await import('./changes.ts');
		await db.update(schema.invite).set({ secretEnc: null }).where(eq(schema.invite.competitionId, comp.id));
		let creating: Promise<unknown> = Promise.resolve();
		await db.transaction(async (tx) => {
			await tx
				.select()
				.from(schema.invite)
				.where(and(eq(schema.invite.stationId, s2), eq(schema.invite.lead, true)))
				.for('share');
			creating = create();
			await new Promise((r) => setTimeout(r, 300));
			await recordChange(tx, comp.id, 'score', null);
		});
		await creating;
		expect((await active()).every((i) => i.secretEnc)).toBe(true);
	});
});
