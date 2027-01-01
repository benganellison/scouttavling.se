/**
 * Integration test against the dev/CI database: station leads (kontrollansvariga). Who may decide and
 * correct, through the real address with signed requests; what HQ and leads can change afterwards; when
 * HQ is alarmed; the invites and the role itself. All data is invented and removed afterwards.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { LeadAnswer, LeadRequest, Snapshot } from '#lib/field/protocol.ts';
import type { Choice } from './reports.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('station leads (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { inCompetition } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { and, eq, gt } = await import('drizzle-orm');
	const { randomBytes } = await import('node:crypto');
	const { redeemInvite, inviteInfo } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { signingKey, GRANT_ISSUER } = await import('./field/keys.ts');
	const { syncCommands } = await import('./field/commands.ts');
	const { buildSnapshot } = await import('./field/snapshot.ts');
	const { generateDeviceKey, signCommand, signJws, signLeadRequest, uuidv7, CMD_TYP, GRANT_TYP, LEAD_TYP } = await import('#lib/field/protocol.ts');
	const { decisionsAbout, listConflicts, openDecisions } = await import('./reports.ts');
	const { correctScore, decideConflict, setNote, submitReport, withdrawReport } = await import('./testing/reports.ts');
	const { loadDashboard } = await import('./dashboard.ts');
	const { setLead } = await import('./leads.ts');
	const { listAudit } = await import('./audit.ts');
	const { activeInvites, decryptSecret, rotateInvite } = await import('./invites.ts');
	const { createNextEdition, planNextEdition } = await import('./series.ts');
	const { latestSeq } = await import('./changes.ts');
	const { POST: leadRoute } = await import('../../routes/api/v1/field/[slug]/lead/+server.ts');
	const { GET: snapshotRoute } = await import('../../routes/api/v1/field/[slug]/snapshot/+server.ts');

	const run = randomBytes(4).toString('hex');
	const MIN = 60_000;
	const compIds: string[] = [];
	const seriesIds: string[] = [];
	let hqId = '';
	const hq = () => ({ kind: 'hq' as const, userId: hqId });
	const organiser = () => ({ kind: 'user' as const, userId: hqId });

	interface Phone {
		slug: string;
		id: string;
		grant: string;
		key: Awaited<ReturnType<typeof generateDeviceKey>>;
		seq: number;
	}

	async function join(slug: string, secret: string, displayName: string): Promise<Phone> {
		const key = await generateDeviceKey();
		const j = await redeemInvite({ secret, displayName, publicJwk: key.publicJwk });
		return { slug, id: j.deviceId, grant: j.grant, key, seq: 0 };
	}

	/** A competition with two stations (three items and one), a volunteer and a lead at the first. */
	async function competition(name: string) {
		const slug = `leads-${name}-${run}`;
		const [comp] = await db
			.insert(schema.competition)
			.values({ slug, name: 'Kontrollansvarigtest', startDate: '2099-05-15', endDate: '2099-05-15', status: 'live', patrolCodeKey: 'k', createdBy: hqId })
			.returning();
		compIds.push(comp.id);
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: hqId, role: 'owner' });
		const [s1, s2] = await db
			.insert(schema.station)
			.values([1, 2].map((n) => ({ competitionId: comp.id, sort: n, name: `Kontroll ${n}` })))
			.returning();
		const rows = await db
			.insert(schema.scoreItem)
			.values(
				[s1, s1, s1, s2].map((s, n) => ({ stationId: s.id, sort: n, name: `Moment ${n + 1}`, mode: 'RANGE' as const, min: 0, max: 20, styleEnabled: false }))
			)
			.returning();
		const items = rows.sort((a, b) => a.sort - b.sort).map((r) => r.id);
		const invite = async (stationId: string | null, lead = false) =>
			(await inCompetition(withoutAccount(comp.id), (c) => rotateInvite(c, stationId, { lead }), { lock: 'edit' })).secret;
		const secrets = { volunteer: await invite(s1.id), lead: await invite(s1.id, true) };
		return { comp, slug, s1: s1.id, s2: s2.id, items, invite, secrets };
	}
	type Comp = Awaited<ReturnType<typeof competition>>;
	let c: Comp;
	let anna: Phone, erik: Phone, cia: Phone, lea: Phone, leo: Phone;

	beforeAll(async () => {
		const [user] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-leads-${run}`, name: 'Ledning Påhittad' })
			.returning();
		hqId = user.id;
		c = await competition('main');
		[anna, erik, cia] = await Promise.all(['Anna', 'Erik', 'Cia'].map((n) => join(c.slug, c.secrets.volunteer, n)));
		[lea, leo] = await Promise.all(['Lea', 'Leo'].map((n) => join(c.slug, c.secrets.lead, n)));
	});

	afterAll(async () => {
		for (const id of compIds) await db.delete(schema.competition).where(eq(schema.competition.id, id));
		for (const id of seriesIds) await db.delete(schema.series).where(eq(schema.series.id, id));
		if (hqId) await db.delete(schema.appUser).where(eq(schema.appUser.id, hqId));
	});

	// ---------- requests ----------

	const requestFrom = (p: Phone, path: string, init: RequestInit = {}) =>
		new Request(`http://localhost/api/v1/field/${p.slug}/${path}`, { ...init, headers: { authorization: `Grant ${p.grant}` } });
	const ctx = (p: Phone) => authenticateDevice(requestFrom(p, 'snapshot'), p.slug);
	/** SvelteKit's error() is thrown: read the status the client would get. */
	const statusOf = (e: unknown) => (e as { status?: number }).status;

	async function post(p: Phone, jws: unknown): Promise<{ status: number; answer: LeadAnswer }> {
		const request = requestFrom(p, 'lead', { method: 'POST', body: JSON.stringify({ request: jws }) });
		const res = await leadRoute({ request, params: { slug: p.slug } } as unknown as Parameters<typeof leadRoute>[0]);
		return { status: res.status, answer: await res.json() };
	}
	type Act =
		| Omit<Extract<LeadRequest, { type: 'Decide' }>, 'requestId' | 'deviceId' | 'competitionId' | 'clientNow'>
		| Omit<Extract<LeadRequest, { type: 'Correct' }>, 'requestId' | 'deviceId' | 'competitionId' | 'clientNow'>
		| Omit<Extract<LeadRequest, { type: 'Remove' }>, 'requestId' | 'deviceId' | 'competitionId' | 'clientNow'>;
	const envelope = (p: Phone, act: Act, over: Partial<LeadRequest> = {}) =>
		({ requestId: uuidv7(), deviceId: p.id, competitionId: c.comp.id, clientNow: new Date().toISOString(), ...act, ...over }) as LeadRequest;
	const act = async (p: Phone, a: Act, over: Partial<LeadRequest> = {}) => post(p, await signLeadRequest(p.key.privateKey, envelope(p, a, over)));
	const refusal = (status: number, code: string) => ({ status, answer: { ok: false, code } });
	const accepted = { status: 200, answer: { ok: true } };

	async function pull(p: Phone, since: number | null = null): Promise<Snapshot | null> {
		const url = new URL(`http://localhost/api/v1/field/${p.slug}/snapshot${since === null ? '' : `?since=${since}`}`);
		const res = await snapshotRoute({ request: requestFrom(p, 'snapshot'), params: { slug: p.slug }, url } as unknown as Parameters<typeof snapshotRoute>[0]);
		const s = await res.json();
		return s.unchanged ? null : s;
	}

	// ---------- one patrol ----------

	let nextPatrol = 100;
	async function newPatrol(at: Comp = c) {
		const n = nextPatrol++;
		const [p] = await db
			.insert(schema.patrolWithRemoved)
			.values({ competitionId: at.comp.id, number: n, name: `P${n}`, troop: 'Testkåren' })
			.returning();
		const where = (item: number) => ({ competitionId: at.comp.id, patrolId: p.id, itemId: at.items[item - 1] });
		const row = async (item: number) =>
			(
				await db
					.select()
					.from(schema.score)
					.where(and(eq(schema.score.patrolId, p.id), eq(schema.score.itemId, at.items[item - 1])))
			)[0];
		const conflict = async (now?: Date) => (await listConflicts(at.comp.id, now)).find((x) => x.patrolId === p.id) ?? null;
		const version = async (item: number) => (await row(item))?.version ?? null;
		return {
			id: p.id,
			where,
			row,
			conflict,
			report: (who: Phone, item: number, value: number, note?: string) => submitReport({ ...where(item), deviceId: who.id, raw: { value, style: null }, note }),
			withdraw: (who: Phone, item: number) => withdrawReport({ ...where(item), deviceId: who.id }),
			/** The score that counts, or null. */
			score: async (item: number) => {
				const s = await row(item);
				return s?.state === 'active' ? s.points : null;
			},
			/** Anna and Erik differ about the item. */
			async differ(item = 1) {
				await submitReport({ ...where(item), deviceId: anna.id, raw: { value: 8, style: null } });
				await submitReport({ ...where(item), deviceId: erik.id, raw: { value: 5, style: null } });
			},
			async decideAct(choice: Choice): Promise<Act> {
				const now = (await conflict())!;
				return { type: 'Decide', conflictId: now.id, seen: now.seen, choice };
			},
			async decide(who: Phone, choice: Choice) {
				return act(who, await this.decideAct(choice));
			},
			async correctAct(item: number, value: number | null, baseVersion?: number | null): Promise<Act> {
				const base = {
					patrolId: p.id,
					itemId: at.items[item - 1],
					baseVersion: baseVersion === undefined ? await version(item) : baseVersion,
					seen: (await conflict())?.seen ?? null
				};
				return value === null ? { type: 'Remove', ...base } : { type: 'Correct', ...base, value, style: null };
			},
			async correct(who: Phone, item: number, value: number | null, baseVersion?: number | null) {
				return act(who, await this.correctAct(item, value, baseVersion));
			},
			async hqCorrect(item: number, value: number) {
				return correctScore({ ...where(item), raw: { value, style: null }, baseVersion: await version(item), by: hq() });
			},
			async hqDecide(choice: Choice) {
				const now = (await conflict())!;
				return decideConflict(at.comp.id, now.id, choice, now.seen, hq());
			}
		};
	}
	const pick = (who: Phone, rest?: 'keep' | 'drop'): Choice => ({ use: 'report', deviceId: who.id, ...(rest ? { rest } : {}) });

	// ---------- deciding ----------

	describe('a lead decides a conflict', () => {
		it('between two others: both hear that it is over, and the history says who, as station lead', async () => {
			const p = await newPatrol();
			await p.differ();
			const cursor = await latestSeq(c.comp.id);
			expect((await pull(anna))!.conflicts!.some((x) => x.patrolId === p.id)).toBe(true);
			const shown = (await pull(lea))!.lead!.conflicts.find((x) => x.patrolId === p.id)!;
			expect(await act(lea, { type: 'Decide', conflictId: shown.id, seen: shown.seen, choice: pick(erik) })).toMatchObject(accepted);
			expect([await p.score(1), await p.conflict()]).toEqual([5, null]);
			for (const who of [anna, erik]) expect((await pull(who, cursor))!.conflicts!.filter((x) => x.patrolId === p.id)).toEqual([]);
			expect(await p.row(1)).toMatchObject({ decision: 'report', decidedBy: 'lead', deviceId: erik.id, origin: 'device' });
			const [done] = await db.select().from(schema.conflict).where(eq(schema.conflict.patrolId, p.id));
			expect(done).toMatchObject({ status: 'resolved', resolvedBy: null, resolvedByDevice: lea.id });
			expect(await decisionsAbout(p.id)).toEqual([{ stationId: c.s1, at: done.resolvedAt, by: 'Lea', asLead: true }]);
			const revisions = await db
				.select()
				.from(schema.scoreRevision)
				.where(eq(schema.scoreRevision.scoreId, (await p.row(1)).id))
				.orderBy(schema.scoreRevision.version);
			expect(revisions.at(-1)).toMatchObject({ origin: 'device', deviceId: lea.id, userId: null, reason: 'Konflikt avgjord av kontrollansvarig' });
		});

		it('with their own report in it', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			await p.report(lea, 1, 6);
			expect(await p.decide(lea, pick(lea))).toMatchObject(accepted);
			expect([await p.score(1), await p.conflict()]).toEqual([6, null]);
		});

		it('must say what happens to scores the chosen report lacks, like HQ', async () => {
			const p = await newPatrol();
			await p.differ();
			await p.report(anna, 2, 9);
			expect(await p.decide(lea, pick(erik))).toMatchObject(refusal(400, 'invalid'));
			expect(await p.decide(lea, pick(erik, 'keep'))).toMatchObject(accepted);
			expect([await p.score(1), await p.score(2)]).toEqual([5, 9]);
			expect(await p.row(2)).toMatchObject({ decision: 'report', decidedBy: 'lead' });
		});

		it('is refused when a report has changed since it was shown, or the conflict is over', async () => {
			const p = await newPatrol();
			await p.differ();
			const old = await p.decideAct(pick(erik));
			await p.report(erik, 1, 6);
			expect(await act(lea, old)).toMatchObject(refusal(409, 'changed'));
			expect(await p.score(1)).toBe(8);
			const now = await p.decideAct(pick(erik));
			await p.withdraw(erik, 1);
			expect(await act(lea, now)).toMatchObject(refusal(404, 'gone'));
			expect(await decisionsAbout(p.id)).toEqual([]);
		});

		it('two at the same moment: one decision, one refusal', async () => {
			for (let n = 0; n < 5; n++) {
				const p = await newPatrol();
				await p.differ();
				const [a, b] = [await p.decideAct(pick(anna)), await p.decideAct(pick(erik))];
				const answers = await Promise.all([act(lea, a), act(leo, b)]);
				expect(answers.map((r) => r.status).sort()).toEqual([200, 404]);
				expect(await p.score(1)).toBe(answers[0].answer.ok ? 8 : 5);
			}
			const p = await newPatrol();
			await p.differ();
			const { id, seen } = (await p.conflict())!;
			const byLead = await p.decideAct(pick(anna));
			const [x, y] = await Promise.all([act(lea, byLead), decideConflict(c.comp.id, id, pick(erik), seen, hq())]);
			expect([x.answer.ok, y.ok].sort()).toEqual([false, true]);
		});
	});

	// ---------- who may ----------

	describe('refused by the server, and nothing is changed:', () => {
		let p: Awaited<ReturnType<typeof newPatrol>>;
		beforeAll(async () => {
			p = await newPatrol();
			await p.differ();
			await p.report(anna, 2, 9);
		});
		async function refusesAll(who: Phone, status: number, code: string) {
			expect(await p.decide(who, pick(erik, 'keep'))).toMatchObject(refusal(status, code));
			expect(await p.correct(who, 2, 3)).toMatchObject(refusal(status, code));
			expect(await p.correct(who, 2, null)).toMatchObject(refusal(status, code));
			expect([await p.score(1), await p.score(2), (await p.conflict())!.reports.length]).toEqual([8, 9, 2]);
			// A refusal leaves no trace of the request.
			expect(await db.select().from(schema.command).where(eq(schema.command.deviceId, who.id))).toEqual([]);
		}

		it('an ordinary volunteer', () => refusesAll(cia, 403, 'not_lead'));

		it('a lead at another station', async () => refusesAll(await join(c.slug, await c.invite(c.s2, true), 'Leif'), 403, 'not_lead'));

		it('the start & finish desk, also if its row says lead', async () => {
			const desk = await join(c.slug, await c.invite(null), 'Desk');
			await refusesAll(desk, 403, 'not_lead');
			await db.update(schema.device).set({ isLead: true }).where(eq(schema.device.id, desk.id));
			await refusesAll(desk, 403, 'not_lead');
		});

		it('a former lead, from the next request', async () => {
			const who = await join(c.slug, c.secrets.lead, 'Lars');
			await setLead(withoutAccount(c.comp.id), who.id, false, organiser());
			await refusesAll(who, 403, 'not_lead');
		});

		it('a lead in another competition', async () => {
			const other = await competition('other');
			const far = await join(other.slug, other.secrets.lead, 'Fjärran');
			expect(await p.decide(far, pick(erik, 'keep'))).toMatchObject(refusal(400, 'invalid'));
			// Also when it says the right competition for its grant, but names our conflict and patrol.
			const over = { competitionId: other.comp.id };
			expect(await act(far, await p.decideAct(pick(erik, 'keep')), over)).toMatchObject(refusal(404, 'gone'));
			expect(await act(far, await p.correctAct(2, 3), over)).toMatchObject(refusal(400, 'invalid'));
			expect(await p.score(2)).toBe(9);
		});

		it('a station outside the grant', async () => {
			const who = await join(c.slug, c.secrets.lead, 'Utanför');
			who.grant = await regrant(who, { stations: [c.s2] });
			await refusesAll(who, 403, 'not_lead');
		});

		it('a station the phone no longer has, though its grant does', async () => {
			const who = await join(c.slug, c.secrets.lead, 'Flyttad');
			await db
				.update(schema.device)
				.set({ stationIds: [c.s2] })
				.where(eq(schema.device.id, who.id));
			await refusesAll(who, 403, 'not_lead');
		});

		it('a disconnected phone, a replaced code and an expired grant: 401', async () => {
			const revoked = await join(c.slug, c.secrets.lead, 'Frånkopplad');
			await db.update(schema.device).set({ revokedAt: new Date() }).where(eq(schema.device.id, revoked.id));
			const expired = await join(c.slug, c.secrets.lead, 'Utgången');
			expired.grant = await regrant(expired, { exp: Math.floor(Date.now() / 1000) - 60 });
			const replaced = await join(c.slug, c.secrets.lead, 'Gammal kod');
			const [old] = await db
				.insert(schema.invite)
				.values({ competitionId: c.comp.id, stationId: c.s1, role: 'station_volunteer', lead: true, secretHash: `old-${run}`, revokedAt: new Date() })
				.returning();
			await db.update(schema.device).set({ inviteId: old.id }).where(eq(schema.device.id, replaced.id));
			const a = await p.decideAct(pick(erik, 'keep'));
			for (const who of [revoked, expired, replaced]) expect((await act(who, a)).status).toBe(401);
			expect(await p.score(1)).toBe(8);
			// The module refuses the first and the last by itself too: a phone may be disconnected while its request waits.
			for (const who of [revoked, replaced]) {
				const { id, seen } = (await p.conflict())!;
				expect(await decideConflict(c.comp.id, id, pick(erik, 'keep'), seen, { kind: 'lead', deviceId: who.id })).toMatchObject({
					ok: false,
					code: 'not_lead'
				});
			}
		});

		it('a bad signature, or another phone’s', async () => {
			const body = envelope(lea, await p.decideAct(pick(erik, 'keep')));
			const good = await signLeadRequest(lea.key.privateKey, body);
			const [h, , sig] = good.split('.');
			const forged = [h, Buffer.from(JSON.stringify({ ...body, choice: pick(anna, 'keep') })).toString('base64url'), sig].join('.');
			expect(await post(lea, forged)).toMatchObject(refusal(400, 'invalid'));
			// Erik signs in the lead's name; and sends the lead's own request with their own grant.
			expect(await post(lea, await signLeadRequest(erik.key.privateKey, body))).toMatchObject(refusal(400, 'invalid'));
			expect(await post(erik, good)).toMatchObject(refusal(400, 'invalid'));
			for (const junk of ['x', undefined, 7, 'y'.repeat(9000)]) expect(await post(lea, junk)).toMatchObject(refusal(400, 'invalid'));
			expect(await p.score(1)).toBe(8);
		});

		it('a decision sent as a report, and a report sent as a decision', async () => {
			const body = envelope(lea, await p.decideAct(pick(erik, 'keep')));
			const command = {
				commandId: uuidv7(),
				deviceId: lea.id,
				deviceSeq: 1,
				baseVersion: null,
				clientNow: new Date().toISOString(),
				prev: null,
				type: 'SetScore' as const,
				payload: { patrolId: p.id, itemId: c.items[2], value: 1, style: null }
			};
			const { results } = await syncCommands(await ctx(lea), [
				await signLeadRequest(lea.key.privateKey, body),
				await signJws(lea.key.privateKey, { alg: 'ES256', typ: CMD_TYP, kid: lea.id }, body)
			]);
			expect(results.map((r) => r.result)).toEqual(['rejected', 'rejected']);
			expect(await post(lea, await signCommand(lea.key.privateKey, command))).toMatchObject(refusal(400, 'invalid'));
			expect(await post(lea, await signJws(lea.key.privateKey, { alg: 'ES256', typ: LEAD_TYP, kid: lea.id }, command))).toMatchObject(refusal(400, 'invalid'));
			expect([await p.score(1), await p.score(3)]).toEqual([8, null]);
		});

		it('anyone when the competition is closed or suspended', async () => {
			const own = await competition('closed');
			const lead = await join(own.slug, own.secrets.lead, 'Lead');
			const q = await newPatrol(own);
			await q.report(lead, 1, 8);
			const over = { competitionId: own.comp.id };
			await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, own.comp.id));
			expect(await act(lead, await q.correctAct(1, 3), over)).toMatchObject(refusal(400, 'invalid'));
			await db.update(schema.competition).set({ status: 'live', suspendedAt: new Date() }).where(eq(schema.competition.id, own.comp.id));
			expect(await act(lead, await q.correctAct(1, 3), over).catch(statusOf)).toBe(423);
			expect(await q.score(1)).toBe(8);
		});
	});

	/** The phone's grant with other claims, signed by the server's key. */
	async function regrant(p: Phone, claims: Record<string, unknown>) {
		const { privateKey, kid } = await signingKey();
		const old = JSON.parse(Buffer.from(p.grant.split('.')[1], 'base64url').toString());
		expect(old.iss).toBe(GRANT_ISSUER);
		return signJws(privateKey, { alg: 'ES256', typ: GRANT_TYP, kid }, { ...old, ...claims });
	}

	it('removing the role while a decision waits: the decision is refused', async () => {
		const who = await join(c.slug, c.secrets.lead, 'Snart inte');
		const p = await newPatrol();
		await p.differ();
		let release = () => {};
		const held = new Promise<void>((r) => (release = r));
		let locked = () => {};
		const isLocked = new Promise<void>((r) => (locked = r));
		const other = db.transaction(async (tx) => {
			await tx.select().from(schema.patrol).where(eq(schema.patrol.id, p.id)).for('update');
			locked();
			await held;
		});
		await isLocked;
		const deciding = p.decide(who, pick(erik));
		await new Promise((r) => setTimeout(r, 200));
		// Not held up by the waiting decision.
		expect(await setLead(withoutAccount(c.comp.id), who.id, false, organiser())).toEqual({ ok: true, changed: true });
		release();
		await other;
		expect(await deciding).toMatchObject(refusal(403, 'not_lead'));
		expect(await p.score(1)).toBe(8);

		// At the same moment: one or the other first, never an error.
		for (let n = 0; n < 5; n++) {
			const q = await newPatrol();
			await q.differ();
			await setLead(withoutAccount(c.comp.id), who.id, true, organiser());
			const a = await q.decideAct(pick(erik));
			const [d, removed] = await Promise.all([act(who, a), setLead(withoutAccount(c.comp.id), who.id, false, organiser())]);
			expect(removed).toEqual({ ok: true, changed: true });
			expect([200, 403]).toContain(d.status);
			expect(await q.score(1)).toBe(d.answer.ok ? 5 : 8);
		}
	}, 15_000);

	it('the same request again gets the same answer; a refused one may be sent again; one at a time per phone', async () => {
		const p = await newPatrol();
		await p.differ();
		const jws = await signLeadRequest(lea.key.privateKey, envelope(lea, await p.decideAct(pick(erik))));
		// While the first is under way the phone is told to try again, and then it gets its answer.
		const three = await Promise.all([post(lea, jws), post(lea, jws), post(lea, jws)]);
		expect(three.map((r) => r.status).sort()).toEqual([200, 503, 503]);
		expect(three.find((r) => r.status === 503)!.answer).not.toHaveProperty('ok');
		expect((await post(lea, jws)).answer).toEqual({ ok: true, message: 'Rapporten används.' });
		await p.hqCorrect(1, 7);
		expect(await post(lea, jws)).toMatchObject(accepted);
		expect(await p.score(1)).toBe(7);
		// Also when the role was removed before the answer came through.
		await db.update(schema.device).set({ isLead: false }).where(eq(schema.device.id, lea.id));
		try {
			expect(await post(lea, jws)).toMatchObject(accepted);
		} finally {
			await db.update(schema.device).set({ isLead: true }).where(eq(schema.device.id, lea.id));
		}

		const q = await newPatrol();
		await q.report(anna, 1, 8);
		const requestId = uuidv7();
		expect(await act(lea, await q.correctAct(1, 4, 99), { requestId })).toMatchObject(refusal(409, 'changed'));
		expect(await act(lea, await q.correctAct(1, 4), { requestId })).toMatchObject(accepted);
		// Another phone can't use the id, nor read its answer.
		expect(await act(leo, await q.correctAct(1, 2), { requestId })).toMatchObject(refusal(400, 'invalid'));
		// Nor the same phone for something else, which would be answered as done. The time it was sent does not matter.
		const said = await q.correctAct(1, 4, 1);
		expect(await act(lea, said, { requestId, clientNow: '2026-05-09T10:00:00.000Z' })).toMatchObject(accepted);
		for (const other of [await q.correctAct(1, 9), await q.correctAct(1, null)])
			expect(await act(lea, other, { requestId })).toMatchObject(refusal(400, 'invalid'));
		expect(await q.score(1)).toBe(4);
	});

	it('many requests at once from an ordinary volunteer: one is refused at a time, and none waits for the patrol', async () => {
		const p = await newPatrol();
		await p.differ();
		const jws = await signLeadRequest(cia.key.privateKey, envelope(cia, await p.decideAct(pick(erik))));
		await db.transaction(async (tx) => {
			await tx.select().from(schema.patrol).where(eq(schema.patrol.id, p.id)).for('update');
			const all = await Promise.all(Array.from({ length: 100 }, () => post(cia, jws)));
			expect(new Set(all.map((r) => r.status))).toEqual(new Set([403, 503]));
			expect(await post(cia, jws)).toMatchObject(refusal(403, 'not_lead'));
		});
		expect(await p.score(1)).toBe(8);
	});

	it('odd values are refused, not an error', async () => {
		const p = await newPatrol();
		await p.differ();
		const right = await p.decideAct(pick(erik));
		for (const clientNow of ['0000-01-01T00:00:00.000Z', '1999-12-31T23:59:59.000Z', '2100-01-01T00:00:00.000Z'])
			expect(await act(lea, right, { clientNow })).toMatchObject(refusal(400, 'invalid'));
		for (const seen of ['\u0000', '', 'å', 'a b', 'x'.repeat(65)]) {
			expect(await act(lea, { ...right, seen } as Act)).toMatchObject(refusal(400, 'invalid'));
			expect(await act(lea, { ...(await p.correctAct(1, 3)), seen } as Act)).toMatchObject(refusal(400, 'invalid'));
		}
		expect(await p.score(1)).toBe(8);
	});

	// ---------- correcting ----------

	describe('a lead corrects a score', () => {
		it('types another one: it is a decision, and not shown as anybody’s report', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8, 'Annas ord');
			await p.report(lea, 2, 4, 'Leas ord');
			expect(await p.correct(lea, 1, 6)).toMatchObject(accepted);
			expect(await p.correct(lea, 2, 5)).toMatchObject(accepted);
			expect(await p.row(1)).toMatchObject({ points: 6, decision: 'hand', decidedBy: 'lead', deviceId: lea.id, userId: null });
			const [rev] = await db
				.select()
				.from(schema.scoreRevision)
				.where(and(eq(schema.scoreRevision.scoreId, (await p.row(1)).id), eq(schema.scoreRevision.version, 2)));
			expect(rev).toMatchObject({ origin: 'device', deviceId: lea.id, reason: 'Rättad av kontrollansvarig' });
			// The lead's own report on item 2 still says 4, and its comment is not the score's.
			await setNote({ ...p.where(2), deviceId: lea.id, note: 'Ny kommentar' });
			expect((await p.row(2)).note).toBe('Leas ord');
			const seen = (await pull(lea))!.scores.filter((s) => s.patrolId === p.id);
			const of = (item: number) => seen.find((s) => s.itemId === c.items[item - 1])!;
			expect(of(1)).toMatchObject({ points: 6, by: 'Lea', mine: false, fromMe: false, decidedBy: 'lead', othersReported: true });
			expect(of(1).madeAt).toBeUndefined();
			expect(of(2)).toMatchObject({ points: 5, by: 'Lea', mine: true, fromMe: false, own: { points: 4 }, decidedBy: 'lead' });
			expect(of(2).othersReported).toBeUndefined();

			// In a later conflict the score stands apart from the reports, and HQ did not give it.
			await p.report(erik, 2, 1);
			await p.report(lea, 2, 5);
			const view = (await p.conflict())!;
			expect(view.items[1]).toMatchObject({ score: { points: 5 }, apart: true, byHq: false, decidedBy: 'lead' });
		});

		it('removes one, and a volunteer’s later report does not bring it back', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			expect(await p.correct(lea, 1, null)).toMatchObject(accepted);
			expect(await p.row(1)).toMatchObject({ state: 'void', decision: 'hand', decidedBy: 'lead' });
			expect(await p.correct(lea, 1, null)).toMatchObject(accepted); // already gone
			await p.report(erik, 1, 5);
			expect([await p.score(1), (await p.conflict())?.decidedBefore]).toEqual([null, true]);
		});

		it('closes an open conflict about the item, also with the score that stands', async () => {
			for (const value of [8, 3, null]) {
				const p = await newPatrol();
				await p.differ();
				expect(await p.correct(lea, 1, value)).toMatchObject(accepted);
				expect([await p.score(1), await p.conflict()]).toEqual([value, null]);
				expect(await decisionsAbout(p.id)).toMatchObject([{ by: 'Lea', asLead: true }]);
			}
		});

		it('not from an old page, not with an invalid score, and not where there is nothing', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			const old = await p.correctAct(1, 6);
			await p.report(anna, 1, 9);
			expect(await act(lea, old)).toMatchObject(refusal(409, 'changed'));
			expect(await p.correct(lea, 1, null, 1)).toMatchObject(refusal(409, 'changed'));
			expect(await p.correct(lea, 1, 99)).toMatchObject(refusal(400, 'invalid'));
			expect(await p.correct(lea, 2, 5)).toMatchObject(refusal(400, 'invalid'));
			expect(await p.correct(lea, 2, null)).toMatchObject(refusal(400, 'invalid'));
			expect([await p.score(1), await p.score(2)]).toEqual([9, null]);
		});

		it('not when a report has come that the lead has not been shown: the conflict stays open', async () => {
			for (const value of [6, null]) {
				const p = await newPatrol();
				await p.report(anna, 1, 5);
				const old = await p.correctAct(1, value);
				await p.report(erik, 1, 9);
				const first = await act(lea, old);
				expect(first).toMatchObject(refusal(409, 'changed'));
				expect((first.answer as { message: string }).message).toContain('Titta på konflikten');
				// Another one, while the lead looks at that conflict.
				const shown = await p.correctAct(1, value);
				await p.report(cia, 1, 7);
				expect(await act(lea, shown)).toMatchObject(refusal(409, 'changed'));
				expect([await p.score(1), (await p.conflict())!.reports.length]).toEqual([5, 3]);
				expect(await p.correct(lea, 1, value)).toMatchObject(accepted);
				expect([await p.score(1), await p.conflict()]).toEqual([value, null]);
			}
			// A conflict about another item says nothing about this score.
			const q = await newPatrol();
			await q.report(anna, 2, 5);
			const about2 = await q.correctAct(2, 6);
			await q.differ(1);
			expect(await act(lea, about2)).toMatchObject(accepted);
		});

		it('not when the conflict that was shown is over, also if the points are the same', async () => {
			// Another lead picks the report that counted, or types its points.
			for (const settle of [
				async (p: Awaited<ReturnType<typeof newPatrol>>) => p.decide(leo, pick(anna)),
				async (p: Awaited<ReturnType<typeof newPatrol>>) => p.correct(leo, 1, 8)
			]) {
				const p = await newPatrol();
				await p.differ();
				const old = await p.correctAct(1, 6);
				expect(await settle(p)).toMatchObject(accepted);
				expect(await act(lea, old)).toMatchObject(refusal(409, 'changed'));
				expect(await p.row(1)).toMatchObject({ points: 8, decidedBy: 'lead' });
				expect(await p.correct(lea, 1, 6)).toMatchObject(accepted);
			}
			// A decision and a correction at the same moment.
			const q = await newPatrol();
			await q.differ();
			const [a, b] = [await q.decideAct(pick(anna)), await q.correctAct(1, 6)];
			const answers = await Promise.all([act(leo, a), act(lea, b)]);
			expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
		});

		it('two at the same moment: one correction, one refusal', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			const [a, b] = [await p.correctAct(1, 3), await p.correctAct(1, 4)];
			const answers = await Promise.all([act(lea, a), act(leo, b)]);
			expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
		});
	});

	// ---------- what comes after ----------

	describe('after a lead’s decision', () => {
		it('a later differing report opens a new conflict that a lead can decide', async () => {
			const p = await newPatrol();
			await p.differ();
			await p.decide(lea, pick(erik));
			expect(await p.report(cia, 1, 3)).toMatchObject({ result: 'conflict', server: { points: 5 } });
			expect(await p.conflict()).toMatchObject({ hqOnly: false, decidedBefore: true });
			expect(await p.decide(leo, { use: 'current' })).toMatchObject(accepted);
			expect([await p.score(1), await p.conflict()]).toEqual([5, null]);
			// Kept, not typed: it is still Erik's report.
			expect(await p.row(1)).toMatchObject({ decision: 'hand', decidedBy: 'lead', origin: 'device', deviceId: erik.id });
			expect((await pull(erik))!.scores.find((s) => s.patrolId === p.id)).toMatchObject({ by: 'Erik', fromMe: true, decidedBy: 'lead' });
		});

		it('so does withdrawing the chosen report', async () => {
			const p = await newPatrol();
			await p.differ();
			await p.decide(lea, pick(erik));
			await p.withdraw(erik, 1);
			expect([await p.score(1), (await p.conflict())?.hqOnly]).toEqual([5, false]);
			expect(await p.decide(lea, { use: 'none' })).toMatchObject(accepted);
			expect([await p.score(1), await p.conflict()]).toEqual([null, null]);
		});

		it('HQ can change it, and then only HQ', async () => {
			const p = await newPatrol();
			await p.differ();
			await p.decide(lea, pick(erik));
			expect(await p.hqCorrect(1, 7)).toMatchObject({ result: 'accepted' });
			expect(await p.row(1)).toMatchObject({ points: 7, decidedBy: 'hq', deviceId: null });
			expect(await p.correct(lea, 1, 5)).toMatchObject(refusal(403, 'hq'));
			// HQ keeps a score a lead typed: it is HQ's from then on, and no report of the lead's.
			const q = await newPatrol();
			await q.report(lea, 1, 8);
			await q.correct(lea, 1, 6);
			await q.report(anna, 1, 2);
			expect(await q.hqDecide({ use: 'current' })).toMatchObject({ ok: true });
			expect((await pull(lea))!.scores.find((s) => s.patrolId === q.id)).toMatchObject({ points: 6, by: 'Tävlingsledningen', fromMe: false, decidedBy: 'hq' });
		});

		it('HQ saves the same points: they are HQ’s from then on, and the history shows it', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			await p.correct(lea, 1, 6);
			const { version } = await p.row(1);
			expect(await p.hqCorrect(1, 6)).toEqual({ result: 'accepted', version: version + 1 });
			expect(await p.row(1)).toMatchObject({ points: 6, decision: 'hand', decidedBy: 'hq', userId: hqId, deviceId: null });
			expect(await p.correct(lea, 1, 2)).toMatchObject(refusal(403, 'hq'));
			// Once more changes nothing, nor does it for a score nobody has decided.
			expect(await p.hqCorrect(1, 6)).toMatchObject({ result: 'duplicate' });
			await p.report(anna, 2, 8);
			expect(await p.hqCorrect(2, 8)).toMatchObject({ result: 'duplicate' });
			expect((await p.row(2)).decidedBy).toBeNull();
		});

		// Slow because it is long: about forty reports, corrections and decisions, one after the other.
		it('HQ decides a conflict: what a lead has typed on other items is HQ’s too', async () => {
			for (const choice of [pick(anna), { use: 'current' }] as Choice[]) {
				const p = await newPatrol();
				await p.differ();
				await p.decide(lea, pick(anna));
				await p.report(erik, 1, 4);
				await p.report(anna, 2, 9);
				await p.correct(lea, 2, 7);
				await p.correct(lea, 2, 7);
				await p.report(anna, 3, 9);
				await p.correct(lea, 3, null);
				// A refused choice changes nothing.
				expect(await p.hqDecide(pick(cia))).toMatchObject({ ok: false });
				expect((await p.row(2)).decidedBy).toBe('lead');
				expect(await p.hqDecide(choice)).toMatchObject({ ok: true });
				expect([await p.score(1), await p.score(2), await p.score(3)]).toEqual([8, 7, null]);
				for (const item of [1, 2, 3]) {
					expect((await p.row(item)).decidedBy).toBe('hq');
					expect(await p.correct(lea, item, 1)).toMatchObject(refusal(403, 'hq'));
				}
			}
			// Also a score that the lead left out by picking a report without it.
			const r = await newPatrol();
			await r.differ();
			await r.report(anna, 2, 9);
			await r.decide(lea, pick(erik, 'drop'));
			expect(await r.row(2)).toMatchObject({ state: 'void', decidedBy: 'lead' });
			await r.report(cia, 1, 3);
			expect(await r.hqDecide(pick(cia))).toMatchObject({ ok: true });
			expect(await r.correct(lea, 2, 5)).toMatchObject(refusal(403, 'hq'));
			// A lead who decides changes nothing about the others.
			const q = await newPatrol();
			await q.report(anna, 2, 9);
			await q.correct(lea, 2, 7);
			await q.differ();
			await q.decide(lea, pick(anna));
			expect(await q.row(2)).toMatchObject({ points: 7, decidedBy: 'lead' });
		}, 15_000);
	});

	describe('what HQ has decided is HQ’s', () => {
		it('one such item, open or not, makes the whole conflict theirs; the lead sees that', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			await p.hqCorrect(1, 7);
			await p.differ(2);
			const view = (await p.conflict())!;
			expect(view).toMatchObject({ hqOnly: true, waitsForLead: false });
			expect(view.items.map((i) => [i.open, i.decidedBy])).toEqual([
				[false, 'hq'],
				[true, null]
			]);
			expect(await p.decide(lea, pick(anna, 'keep'))).toMatchObject(refusal(403, 'hq'));
			expect(await p.correct(lea, 1, 5)).toMatchObject(refusal(403, 'hq'));
			// The open item is part of HQ's conflict.
			expect(await p.correct(lea, 2, 5)).toMatchObject(refusal(403, 'hq'));
			expect([await p.score(1), await p.score(2)]).toEqual([7, 8]);
			expect((await pull(lea))!.lead!.conflicts.find((x) => x.patrolId === p.id)).toMatchObject({ hqOnly: true });
			expect((await pull(anna))!.conflicts!.find((x) => x.patrolId === p.id)).toMatchObject({ hqOnly: true });
			await p.hqDecide(pick(erik));
			expect([await p.score(1), await p.score(2)]).toEqual([7, 5]);
		});

		it('an item HQ has not touched can still be corrected when nothing is open', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			await p.report(anna, 2, 8);
			await p.hqCorrect(1, 7);
			expect(await p.correct(lea, 2, 5)).toMatchObject(accepted);
			expect([await p.score(1), await p.score(2)]).toEqual([7, 5]);
		});

		it('a lead’s report about it changes nothing', async () => {
			const p = await newPatrol();
			await p.report(lea, 1, 8);
			await p.hqCorrect(1, 7);
			expect(await p.report(lea, 1, 9)).toMatchObject({ result: 'conflict' });
			expect(await p.score(1)).toBe(7);
			expect(await p.decide(lea, pick(lea))).toMatchObject(refusal(403, 'hq'));
		});

		it('so is everything from before leads, imported, on paper, or without a report', async () => {
			const cases = [
				{ origin: 'device', decision: 'report', deviceId: () => anna.id },
				{ origin: 'admin', decision: 'hand' },
				{ origin: 'admin', decision: null },
				{ origin: 'paper', decision: null },
				{ origin: 'device', decision: null, deviceId: () => anna.id }
			] as const;
			for (const { origin, decision, ...rest } of cases) {
				const p = await newPatrol();
				const deviceId = 'deviceId' in rest ? rest.deviceId() : null;
				await db.insert(schema.score).values({ ...p.where(1), points: 9, raw: { value: 9, style: null }, origin, decision, deviceId });
				expect((await pull(lea))!.scores.find((s) => s.patrolId === p.id)?.decidedBy).toBe('hq');
				expect(await p.correct(lea, 1, 3)).toMatchObject(refusal(403, 'hq'));
				await p.report(erik, 1, 5);
				expect(await p.conflict()).toMatchObject({ hqOnly: true });
				expect(await p.decide(lea, pick(erik))).toMatchObject(refusal(403, 'hq'));
				expect(await p.score(1)).toBe(9);
			}
		});
	});

	// ---------- what the phones get ----------

	describe('the snapshot', () => {
		it('gives a lead every open conflict at the station with comments, and nobody else any of it', async () => {
			const p = await newPatrol();
			await p.report(anna, 1, 8, 'Hemligt från Anna');
			await p.report(erik, 1, 5);
			await p.report(anna, 2, 9);
			const theirs = (await pull(lea))!;
			const x = theirs.lead!.conflicts.find((k) => k.patrolId === p.id)!;
			expect(x).toMatchObject({ stationId: c.s1, hqOnly: false, decidedBefore: false, seen: (await p.conflict())!.seen });
			expect(x.items).toEqual([
				{ itemId: c.items[0], open: true, score: { points: 8, stylePoints: 0 }, apart: false },
				{ itemId: c.items[1], open: false, score: { points: 9, stylePoints: 0 }, apart: false }
			]);
			expect(x.reports.map(({ at: _, ...r }) => r)).toEqual([
				{
					deviceId: anna.id,
					by: 'Anna',
					withdrawn: false,
					values: [
						{ points: 8, stylePoints: 0 },
						{ points: 9, stylePoints: 0 }
					],
					note: 'Hemligt från Anna',
					counts: [true, true],
					countsNow: true,
					missing: [],
					partlyAgrees: false,
					mine: false
				},
				{
					deviceId: erik.id,
					by: 'Erik',
					withdrawn: false,
					values: [{ points: 5, stylePoints: 0 }, null],
					note: null,
					counts: [false, false],
					countsNow: false,
					missing: [c.items[1]],
					partlyAgrees: false,
					mine: false
				}
			]);
			expect(theirs.conflicts!.filter((k) => k.patrolId === p.id)).toEqual([]);

			for (const who of [erik, cia]) {
				const s = (await pull(who))!;
				expect(s.lead).toBeUndefined();
				expect(JSON.stringify(s)).not.toContain('Hemligt');
				expect(s.scores.some((k) => k.othersReported)).toBe(false);
			}
			expect((await pull(cia))!.conflicts).toEqual([]);
			const away = await join(c.slug, await c.invite(c.s2, true), 'Lead vid tvåan');
			expect((await pull(away))!.lead).toEqual({ conflicts: [] });
		});

		it('a changed comment is news for leads only; HQ’s page still hears of it', async () => {
			const p = await newPatrol();
			await p.differ();
			const cursor = await latestSeq(c.comp.id);
			await setNote({ ...p.where(1), deviceId: anna.id, note: 'Bara för den som avgör' });
			for (const who of [anna, erik, cia]) expect(await pull(who, cursor)).toBeNull();
			expect(JSON.stringify((await pull(lea, cursor))!.lead)).toContain('Bara för den som avgör');
			const news = await db
				.select({ kind: schema.changeLog.kind, id: schema.changeLog.entityId })
				.from(schema.changeLog)
				.where(and(eq(schema.changeLog.competitionId, c.comp.id), gt(schema.changeLog.seq, cursor)));
			expect(news).toEqual([{ kind: 'comment', id: (await p.conflict())!.id }]);
			const away = await join(c.slug, await c.invite(c.s2, true), 'Långt bort');
			await pull(away);
			const later = await latestSeq(c.comp.id);
			await setNote({ ...p.where(1), deviceId: anna.id, note: 'Igen' });
			expect(await pull(away, later)).toBeNull();
		});

		it('tells a phone that it got or lost the role, without joining again, and no other phone', async () => {
			const who = await join(c.slug, c.secrets.volunteer, 'Blivande');
			await pull(who);
			let cursor = await latestSeq(c.comp.id);
			expect(await pull(who, cursor)).toBeNull();
			await setLead(withoutAccount(c.comp.id), who.id, true, organiser());
			expect((await pull(who, cursor))!.lead).toBeDefined();
			expect(await pull(cia, cursor)).toBeNull();
			const p = await newPatrol();
			await p.differ();
			expect(await p.decide(who, pick(anna))).toMatchObject(accepted);
			cursor = await latestSeq(c.comp.id);
			await setLead(withoutAccount(c.comp.id), who.id, false, organiser());
			const after = (await pull(who, cursor))!;
			expect(after.lead).toBeUndefined();
			expect(after.device.revoked).toBe(false);
		});

		it('does not lose a role given between the request and the pack', async () => {
			const who = await join(c.slug, c.secrets.volunteer, 'Precis');
			const before = await ctx(who);
			await setLead(withoutAccount(c.comp.id), who.id, true, organiser());
			expect(await buildSnapshot(before, null)).toMatchObject({ lead: {} });
		});
	});

	// ---------- the alarm ----------

	describe('HQ’s alarm', () => {
		let own: Comp;
		let lead: Phone;
		let p: Awaited<ReturnType<typeof newPatrol>>;
		let opened: Date;
		const at = (minutes: number) => new Date(opened.getTime() + minutes * MIN);
		const heard = (who: Phone, when: Date | null) => db.update(schema.device).set({ lastSeenAt: when }).where(eq(schema.device.id, who.id));
		const alarm = async (now: Date) => (await loadDashboard(own.comp, now.getTime())).alarms.find((a) => a.kind === 'conflict');
		async function open(q: Awaited<ReturnType<typeof newPatrol>>, when: Date, who = [a1, a2]) {
			await q.report(who[0], 1, 8);
			await q.report(who[1], 1, 5);
			await db.update(schema.conflict).set({ createdAt: when }).where(eq(schema.conflict.patrolId, q.id));
		}
		let a1: Phone, a2: Phone;

		beforeAll(async () => {
			own = await competition('alarm');
			lead = await join(own.slug, own.secrets.lead, 'Lead');
			[a1, a2] = [await join(own.slug, own.secrets.volunteer, 'Ett'), await join(own.slug, own.secrets.volunteer, 'Två')];
			p = await newPatrol(own);
			opened = new Date(Date.now() - 60 * MIN);
			await open(p, opened);
		});

		it('comes at once without a lead, also when the lead has never been heard of', async () => {
			await heard(lead, null);
			expect(await openDecisions(own.comp.id, at(0))).toMatchObject({ due: [{ createdAt: opened }], nextCheckAt: null });
			expect(await p.conflict(at(1))).toMatchObject({ waitsForLead: false, checkAt: null });
		});

		it('waits 15 minutes with one, and the page knows when to look again', async () => {
			await heard(lead, at(10));
			expect(await openDecisions(own.comp.id, at(14))).toEqual({ due: [], waiting: 1, nextCheckAt: at(15) });
			expect(await p.conflict(at(14))).toMatchObject({ waitsForLead: true, alarmAt: at(15), checkAt: at(15) });
			expect(await alarm(at(14))).toBeUndefined();
			expect(await loadDashboard(own.comp, at(14).getTime())).toMatchObject({ waitingForLead: 1, nextCheckAt: at(15) });
			expect(await loadDashboard(own.comp, at(15).getTime())).toMatchObject({ waitingForLead: 0 });
			expect(await alarm(at(15))).toMatchObject({ title: '1 öppen poängkonflikt' });
			// The lead can still decide it, until the phone goes quiet.
			expect(await p.conflict(at(16))).toMatchObject({ waitsForLead: true, checkAt: at(25) });
		});

		it('comes when the last lead’s phone goes quiet', async () => {
			await heard(lead, at(-10));
			expect(await openDecisions(own.comp.id, at(4))).toEqual({ due: [], waiting: 1, nextCheckAt: at(5) });
			expect((await openDecisions(own.comp.id, at(5))).due).toHaveLength(1);
			const second = await join(own.slug, own.secrets.lead, 'Andra');
			await heard(second, at(3));
			expect((await openDecisions(own.comp.id, at(5))).due).toEqual([]);
			// A disconnected phone, and one that no longer is a lead, are none.
			await setLead(withoutAccount(own.comp.id), second.id, false, organiser());
			expect((await openDecisions(own.comp.id, at(5))).due).toHaveLength(1);
			await setLead(withoutAccount(own.comp.id), second.id, true, organiser());
			await db.update(schema.device).set({ revokedAt: new Date() }).where(eq(schema.device.id, second.id));
			expect((await openDecisions(own.comp.id, at(5))).due).toHaveLength(1);
		});

		it('comes at once when the leads’ code is replaced: their phones are out', async () => {
			const other = await competition('alarm-code');
			const theirs = await join(other.slug, other.secrets.lead, 'Lead');
			await heard(theirs, at(0));
			const q = await newPatrol(other);
			await open(q, opened, [await join(other.slug, other.secrets.volunteer, 'Ett'), await join(other.slug, other.secrets.volunteer, 'Två')]);
			expect(await openDecisions(other.comp.id, at(1))).toMatchObject({ due: [], waiting: 1 });
			await other.invite(other.s1, true);
			expect(await openDecisions(other.comp.id, at(1))).toMatchObject({ due: [{ createdAt: opened }], waiting: 0 });
			expect(await q.conflict(at(1))).toMatchObject({ waitsForLead: false });
		});

		it('comes at once when only HQ can decide, and a parked report always does', async () => {
			await heard(lead, at(0));
			const q = await newPatrol(own);
			await q.report(a1, 2, 8);
			await q.hqCorrect(2, 7);
			await open(q, at(1));
			const parkedId = (
				await db
					.insert(schema.scoreConflict)
					.values({ ...q.where(3), kind: 'quarantine', existing: {}, incoming: { type: 'SetScore' }, createdAt: at(2) })
					.returning()
			)[0].id;
			const hqs = (await q.conflict())!;
			expect((await openDecisions(own.comp.id, at(3))).due.map((d) => d.id)).toEqual([parkedId, hqs.id]);
			await q.hqDecide({ use: 'report', deviceId: a1.id, rest: 'keep' });
			await db.delete(schema.scoreConflict).where(eq(schema.scoreConflict.id, parkedId));
		});

		it('comes again when a removed patrol is restored, also when its conflict was acknowledged; meanwhile there is none', async () => {
			const { acknowledgeAlarm, acknowledged, forgetConflictAcks } = await import('./alarmAcks.ts');
			const { removePatrol, restorePatrol } = await import('./patrols.ts');
			await heard(lead, at(0));
			const first = (await alarm(at(20)))!;
			acknowledgeAlarm(own.comp.id, first.key);
			acknowledgeAlarm(own.comp.id, 'offline:x');
			expect(await alarm(at(20))).toBeUndefined();
			const mine = async () => (await buildSnapshot(await ctx(lead), null)) as { lead?: { conflicts: { patrolId: string }[] } };
			const old = await p.decideAct({ use: 'report', deviceId: a1.id });
			await inCompetition(withoutAccount(own.comp.id), (c) => removePatrol(c, p.id, { via: 'organiser', userId: null }));
			expect(await openDecisions(own.comp.id, at(20))).toEqual({ due: [], waiting: 0, nextCheckAt: null });
			expect((await mine()).lead!.conflicts).toEqual([]);
			expect(await act(lead, old, { competitionId: own.comp.id })).toMatchObject({ status: 404, answer: { ok: false, code: 'gone' } });
			await inCompetition(withoutAccount(own.comp.id), (c) => restorePatrol(c, p.id), { lock: 'edit' });
			forgetConflictAcks(own.comp.id);
			expect(await alarm(at(20))).toMatchObject({ title: '1 öppen poängkonflikt' });
			expect((await mine()).lead!.conflicts).toMatchObject([{ patrolId: p.id }]);
			expect([...acknowledged(own.comp.id)]).toEqual(['offline:x']);
		});

		it('one more that becomes due alarms again after the first is acknowledged, and it goes when a lead decides', async () => {
			const { acknowledgeAlarm } = await import('./alarmAcks.ts');
			await heard(lead, at(30));
			const q = await newPatrol(own);
			await open(q, at(10));
			await db.insert(schema.scoreConflict).values({ ...q.where(3), kind: 'quarantine', existing: {}, incoming: { type: 'SetScore' }, createdAt: at(20) });
			const decide = async (x: typeof q) => act(lead, await x.decideAct({ use: 'report', deviceId: a1.id }), { competitionId: own.comp.id });
			const first = (await alarm(at(21)))!;
			expect(first.title).toBe('2 öppna poängkonflikter');
			acknowledgeAlarm(own.comp.id, first.key);
			expect(await alarm(at(21))).toBeUndefined();
			// One is decided and another becomes due: as many as before with the same newest one, and still a new alarm.
			expect(await decide(p)).toMatchObject(accepted);
			await heard(lead, at(30));
			const second = (await alarm(at(26)))!;
			expect([second.title, second.key === first.key]).toEqual([first.title, false]);
			await db.delete(schema.scoreConflict).where(eq(schema.scoreConflict.competitionId, own.comp.id));
			expect(await decide(q)).toMatchObject(accepted);
			expect(await openDecisions(own.comp.id, at(60))).toEqual({ due: [], waiting: 0, nextCheckAt: null });
		});
	});

	describe('contact', () => {
		const lastSeen = async (who: Phone) => (await db.select().from(schema.device).where(eq(schema.device.id, who.id)))[0].lastSeenAt?.getTime() ?? null;
		const set = (who: Phone, ago: number) =>
			db
				.update(schema.device)
				.set({ lastSeenAt: new Date(Date.now() - ago) })
				.where(eq(schema.device.id, who.id));

		it('is noted when nothing has changed too, at most once a minute, and not for a phone that is out', async () => {
			const who = await join(c.slug, c.secrets.volunteer, 'Tyst');
			const cursor = await latestSeq(c.comp.id);
			await set(who, 5 * MIN);
			expect(await pull(who, cursor)).toBeNull();
			const noted = (await lastSeen(who))!;
			expect(Date.now() - noted).toBeLessThan(10_000);
			await pull(who, cursor);
			await syncCommands(await ctx(who), []);
			expect(await lastSeen(who)).toBe(noted);
			await set(who, 5 * MIN);
			const before = await lastSeen(who);
			await db.update(schema.device).set({ revokedAt: new Date() }).where(eq(schema.device.id, who.id));
			await syncCommands(await ctx(who), []);
			expect(await lastSeen(who)).toBe(before);
		});

		it('is noted by reports, and by a lead’s request, also a refused one', async () => {
			const who = await join(c.slug, c.secrets.lead, 'Hörs');
			const p = await newPatrol();
			await p.report(anna, 1, 8);
			for (const contact of [
				async () => void (await syncCommands(await ctx(who), [])),
				async () => void (await p.correct(who, 1, 5)),
				async () => void (await p.correct(who, 1, 4, 99))
			]) {
				await set(who, 5 * MIN);
				await contact();
				expect(Date.now() - (await lastSeen(who))!).toBeLessThan(10_000);
			}
		});

		it('by a lead after a silence, while a conflict is open, tells HQ’s page', async () => {
			const p = await newPatrol();
			await p.differ();
			const newsAfter = async (ago: number, who = lea) => {
				await set(who, ago);
				const cursor = await latestSeq(c.comp.id);
				expect(await pull(who, cursor)).toBeNull();
				return (await latestSeq(c.comp.id)) - cursor;
			};
			expect(await newsAfter(16 * MIN)).toBe(1);
			expect(await newsAfter(10 * MIN)).toBe(0);
			expect(await newsAfter(16 * MIN, anna)).toBe(0);
			await p.decide(lea, pick(anna));
		});
	});

	// ---------- the role and the invites ----------

	describe('the role', () => {
		it('is in the history, by id, only when it changed', async () => {
			const who = await join(c.slug, c.secrets.volunteer, 'Nils Påhittad');
			expect(await setLead(withoutAccount(c.comp.id), who.id, true, organiser())).toEqual({ ok: true, changed: true });
			expect(await setLead(withoutAccount(c.comp.id), who.id, true, organiser())).toEqual({ ok: true, changed: false });
			expect(await setLead(withoutAccount(c.comp.id), who.id, false, organiser())).toEqual({ ok: true, changed: true });
			const log = (await listAudit({ competitionId: c.comp.id, action: 'lead.' })).filter((r) => r.details.deviceId === who.id);
			expect(log.map((r) => [r.action, r.subjectName, r.details])).toEqual([
				['lead.remove', 'Nils Påhittad', { deviceId: who.id, stationId: c.s1 }],
				['lead.give', 'Nils Påhittad', { deviceId: who.id, stationId: c.s1 }]
			]);
		});

		it('is not for the desk, a disconnected phone, one with an old code, or one in another competition; removing always works', async () => {
			const desk = await join(c.slug, await c.invite(null), 'Desk');
			const gone = await join(c.slug, c.secrets.volunteer, 'Borta');
			await db.update(schema.device).set({ revokedAt: new Date() }).where(eq(schema.device.id, gone.id));
			const old = await join(c.slug, await c.invite(c.s2), 'Gammal');
			await c.invite(c.s2);
			for (const who of [desk, gone, old]) {
				expect(await setLead(withoutAccount(c.comp.id), who.id, true, organiser())).toMatchObject({ ok: false, status: 400 });
				await db.update(schema.device).set({ isLead: true }).where(eq(schema.device.id, who.id));
				expect(await setLead(withoutAccount(c.comp.id), who.id, false, organiser())).toEqual({ ok: true, changed: true });
			}
			const other = await competition('role');
			expect(await setLead(withoutAccount(other.comp.id), lea.id, false, organiser())).toMatchObject({ ok: false, status: 404 });
		});
	});

	describe('the lead’s invite', () => {
		it('a name can’t say that it is a lead’s', async () => {
			const own = await competition('names');
			const nameOf = async (name: string) =>
				(
					await db
						.select()
						.from(schema.device)
						.where(eq(schema.device.id, (await join(own.slug, own.secrets.volunteer, name)).id))
				)[0].displayName;
			expect(await nameOf('Anna (kontrollansvarig)')).toBe('Anna');
			expect(await nameOf(' Anna  (Kontrollansvarig) (kontrollansvarig) ')).toBe('Anna');
			expect(await nameOf(`${'A'.repeat(42)}(kontrollansvarig) och mer`)).toBe('A'.repeat(42));
			expect(await nameOf('Anna (Ettan)')).toBe('Anna (Ettan)');
			expect(await nameOf('(kontrollansvarig)').catch(statusOf)).toBe(400);
		});

		it('joins as lead, and says so before', async () => {
			expect(await inviteInfo(c.secrets.lead)).toMatchObject({ lead: true, station: { id: c.s1 } });
			expect(await inviteInfo(c.secrets.volunteer)).not.toHaveProperty('lead');
			const { publicJwk } = await generateDeviceKey();
			expect(await redeemInvite({ secret: c.secrets.lead, displayName: 'Ny', publicJwk })).toMatchObject({ lead: true, role: 'station_volunteer' });
			expect(await redeemInvite({ secret: c.secrets.volunteer, displayName: 'Ny', publicJwk })).not.toHaveProperty('lead');
		});

		it('is replaced without touching the ordinary one, and the other way round', async () => {
			const own = await competition('invites');
			const phones = { volunteer: await join(own.slug, own.secrets.volunteer, 'V'), lead: await join(own.slug, own.secrets.lead, 'L') };
			const pullStatus = async (p: Phone) => {
				const url = new URL('http://localhost/snapshot');
				const res = await snapshotRoute({ request: requestFrom(p, 'snapshot'), params: { slug: p.slug }, url } as unknown as Parameters<
					typeof snapshotRoute
				>[0]);
				return res.status;
			};
			const newVolunteer = await own.invite(own.s1);
			expect([await pullStatus(phones.volunteer), await pullStatus(phones.lead)]).toEqual([401, 200]);
			expect([await inviteInfo(own.secrets.volunteer), !!(await inviteInfo(own.secrets.lead))]).toEqual([null, true]);
			const v2 = await join(own.slug, newVolunteer, 'V2');
			const cursor = await latestSeq(own.comp.id);
			await own.invite(own.s1, true);
			// HQ's page hears that the station may be without a lead.
			expect(await latestSeq(own.comp.id)).toBe(cursor + 1);
			expect([await pullStatus(v2), await pullStatus(phones.lead)]).toEqual([200, 401]);
			expect([!!(await inviteInfo(newVolunteer)), await inviteInfo(own.secrets.lead)]).toEqual([true, null]);
			await expect(own.invite(null, true)).rejects.toThrow();
		});

		it('is not among the ordinary ones, and next year gets its own of both kinds', async () => {
			const own = await competition('next');
			await own.invite(own.s2);
			await own.invite(null);
			const [ordinary, leads] = [await activeInvites(own.comp.id), await activeInvites(own.comp.id, { lead: true })];
			expect([ordinary.size, [...leads.keys()]]).toEqual([3, [own.s1]]);
			expect([...ordinary.values()].some((i) => i.lead)).toBe(false);

			expect((await planNextEdition(own.comp)).counts).toMatchObject({ invites: 4, leadInvites: 1 });
			const next = await createNextEdition(
				withoutAccount(own.comp.id),
				{ name: 'Nästa', slug: `leads-next2-${run}`, dates: ['2100-05-15'], registrationOpensOn: null, registrationClosesOn: null },
				hqId
			);
			compIds.push(next.id);
			if (next.seriesId) seriesIds.push(next.seriesId);
			const copied = await activeInvites(next.id, { lead: true });
			expect([(await activeInvites(next.id)).size, copied.size]).toEqual([3, 1]);
			const [invite] = copied.values();
			const secret = (await decryptSecret(next.patrolCodeKey, invite.secretEnc))!;
			expect(secret).not.toBe(own.secrets.lead);
			expect(await inviteInfo(secret)).toMatchObject({ lead: true, competition: { slug: next.slug }, station: { name: 'Kontroll 1' } });
			expect(await inviteInfo(own.secrets.lead)).toMatchObject({ competition: { slug: own.slug } });
		});
	});
});
