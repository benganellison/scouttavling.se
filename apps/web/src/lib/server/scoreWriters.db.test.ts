/**
 * Integration test against the dev/CI database: everything about scores and phones that changes a competition,
 * before, during and after the personal-data removal (testing/writers.ts), and what phones are answered when their
 * code, their station or the competition's data is gone. All data is invented and removed afterwards.
 */
import { randomBytes } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import type { BatchDeps } from '#lib/field/verify.ts';
import type { Fields } from './testing/pageEvent.ts';
import type { World, Writer } from './testing/writers.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('writers of scores and phones (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { and, eq } = await import('drizzle-orm');
	const { sha256 } = await import('./auth.ts');
	const { anonymiseCompetition } = await import('./anonymise.ts');
	const { removePersonalData } = await import('./personalData.ts');
	const { listConflicts, listParked } = await import('./reports.ts');
	const { redeemInvite } = await import('./field/join.ts');
	const { authenticateDevice } = await import('./field/device.ts');
	const { databaseDeps, markMessageRead, syncCommands } = await import('./field/commands.ts');
	const { leadRequest } = await import('./field/lead.ts');
	const { buildSnapshot } = await import('./field/snapshot.ts');
	const { generateDeviceKey, signCommand, signLeadRequest, uuidv7 } = await import('#lib/field/protocol.ts');
	const { processBatch } = await import('#lib/field/verify.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { holding, inTurn } = await import('./testing/atOnce.ts');
	const { BUSY } = await import('./inCompetition.ts');
	const { withoutAccount } = await import('./right.ts');
	const { asPhone } = await import('./field/device.ts');
	const { newWorld, testWriters } = await import('./testing/writers.ts');
	const patrolPage = await import('../../routes/admin/[slug]/patrol/[nr]/+page.server.ts');
	const conflictsPage = await import('../../routes/admin/[slug]/conflicts/+page.server.ts');
	const invitesPage = await import('../../routes/admin/[slug]/invites/+page.server.ts');

	interface Phone {
		id: string;
		grant: string;
		privateKey: CryptoKey;
		seq: number;
	}
	async function invited(w: World, invite: Partial<typeof schema.invite.$inferInsert>) {
		const secret = randomBytes(16).toString('base64url');
		await db
			.insert(schema.invite)
			.values({ competitionId: w.comp.id, stationId: w.stations[0], role: 'station_volunteer', ...invite, secretHash: await sha256(secret) });
		return secret;
	}
	async function join(w: World, name: string, invite: Partial<typeof schema.invite.$inferInsert> = {}): Promise<Phone> {
		const { privateKey, publicJwk } = await generateDeviceKey();
		const { grant, deviceId } = await redeemInvite({ secret: await invited(w, invite), displayName: `${name} ${w.mark}`, publicJwk });
		return { id: deviceId, grant, privateKey, seq: 0 };
	}
	/** Lets the phone in, as the first thing in each of its requests. */
	const letIn = (w: World, { grant }: Phone) =>
		authenticateDevice(new Request('http://localhost/', { headers: { authorization: `Grant ${grant}` } }), w.comp.slug);
	const signed = (w: World, phone: Phone, type: string, payload: object) =>
		signCommand(phone.privateKey, {
			v: 1,
			competitionId: w.comp.id,
			deviceId: phone.id,
			commandId: uuidv7(),
			deviceSeq: ++phone.seq,
			clientNow: new Date().toISOString(),
			prev: null,
			baseVersion: 0,
			type,
			payload
		} as never);
	const setScore = (w: World, value: number, { patrol = 0, item = 0 } = {}) => ({
		patrolId: w.patrols[patrol].id,
		itemId: w.items[item],
		value,
		style: null,
		note: w.mark
	});
	async function send(w: World, phone: Phone, type: string, payload: object, more: object = {}) {
		return syncCommands({ ...(await letIn(w, phone)), ...more }, [await signed(w, phone, type, payload)]);
	}

	/**
	 * Patrol 101 has an open conflict at the first station, between Anna's and Erik's reports, and one of Anna's is parked.
	 * All phones have just been in contact, except Lo's, a lead who has been silent for an hour.
	 */
	async function setup(w: World) {
		const phones = {
			anna: await join(w, 'Anna'),
			erik: await join(w, 'Erik'),
			lea: await join(w, 'Lea', { lead: true }),
			lo: await join(w, 'Lo', { lead: true }),
			desk: await join(w, 'Disken', { role: 'startfinish', stationId: null })
		};
		const seen = (at: number, where = eq(schema.device.competitionId, w.comp.id)) =>
			db
				.update(schema.device)
				.set({ lastSeenAt: new Date(at) })
				.where(where);
		await seen(Date.now());
		await seen(Date.now() - 3600_000, eq(schema.device.id, phones.lo.id));
		expect(await send(w, phones.anna, 'SetScore', setScore(w, 12))).toMatchObject({ results: [{ result: 'accepted' }] });
		expect(await send(w, phones.erik, 'SetScore', setScore(w, 15))).toMatchObject({ results: [{ result: 'conflict' }] });
		expect(await send(w, phones.anna, 'SetScore', setScore(w, 3), { superseded: true })).toMatchObject({ results: [{ result: 'quarantined' }] });
		const [message] = await db
			.insert(schema.message)
			.values({ competitionId: w.comp.id, title: w.mark, body: w.mark, audience: 'all' } as never)
			.returning();
		const [conflict] = await listConflicts(w.comp.id);
		const [parked] = await listParked(w.comp.id);
		return { ...w, phones, messageId: message.id, conflict, parked };
	}
	type W = Awaited<ReturnType<typeof setup>>;
	type Name = keyof W['phones'];

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	/** An action of an admin page that reads a form. Owners may do all of it. */
	const page =
		(action: (event: any) => unknown, form: (w: W) => Fields, params?: Record<string, string>): Writer<W>['act'] =>
		async (w, beforeForm) =>
			action(pageEvent({ slug: w.comp.slug, userId: w.owner, form: form(w), params, beforeForm }));
	/* eslint-enable @typescript-eslint/no-explicit-any */

	/** What a phone that the server doesn't know is answered, as on every request after the removal. */
	const UNKNOWN_PHONE = { status: 401, body: { message: 'grant_invalid: Behörigheten gäller inte den här tävlingen' } };
	const unknownPhone = (answer: unknown) => {
		const { status, body } = (answer ?? {}) as { status?: number; body?: { message?: string } };
		return status === UNKNOWN_PHONE.status && body?.message === UNKNOWN_PHONE.body.message;
	};
	type Ctx = Awaited<ReturnType<typeof letIn>>;
	/** A request from a phone: let in, then `beforeForm`, and then what it does. */
	const phone = (who: Name, act: (ctx: Ctx, w: W, phone: Phone) => Promise<unknown>): Writer<W> => ({
		act: async (w, beforeForm) => {
			const ctx = await letIn(w, w.phones[who]);
			await beforeForm();
			return act(ctx, w, w.phones[who]);
		},
		refused: unknownPhone
	});
	const sync = (who: Name, type: string, payload: (w: W) => object, more: object = {}) =>
		phone(who, async (ctx, w, p) => {
			const answer = await syncCommands({ ...ctx, ...more }, [await signed(w, p, type, payload(w))]);
			// In a closed competition a phone's report waits for competition management.
			expect(answer.results).toMatchObject([{ result: expect.stringMatching(/^(accepted|quarantined)$/) }]);
			return answer;
		});
	const ask = (body: (w: W) => object) =>
		phone('lea', async (ctx, w, p) => {
			const request = { v: 1, requestId: uuidv7(), deviceId: p.id, competitionId: w.comp.id, clientNow: new Date().toISOString(), ...body(w) };
			return leadRequest(ctx, await signLeadRequest(p.privateKey, request as never));
		});

	const writers: Record<string, Writer<W>> = {
		'correcting a score': {
			act: page(patrolPage.actions.save, (w) => ({ itemId: w.items[0], value: '7', baseVersion: '1', reason: w.mark }), { nr: '101' })
		},
		'typing the first score': {
			act: page(patrolPage.actions.save, (w) => ({ itemId: w.items[1], value: '7', baseVersion: '', reason: w.mark }), { nr: '102' })
		},
		'deciding a conflict': {
			act: page(conflictsPage.actions.report, (w) => ({ id: w.conflict.id, seen: w.conflict.seen, deviceId: w.phones.erik.id }))
		},
		'using a parked report': { act: page(conflictsPage.actions.useParked, (w) => ({ id: w.parked.id, seen: w.parked.seen })) },
		'discarding a parked report': { act: page(conflictsPage.actions.discardParked, (w) => ({ id: w.parked.id, seen: w.parked.seen })) },
		'disconnecting a phone': { act: page(invitesPage.actions.disconnect, (w) => ({ device: w.phones.anna.id })) },
		'giving the role of station lead': { act: page(invitesPage.actions.lead, (w) => ({ device: w.phones.anna.id, lead: '1' })) },
		'removing the role of station lead': { act: page(invitesPage.actions.lead, (w) => ({ device: w.phones.lea.id, lead: '0' })) },
		'a report': sync('anna', 'SetScore', (w) => setScore(w, 9, { patrol: 1 })),
		'a report that is withdrawn': sync('anna', 'VoidScore', (w) => ({ patrolId: w.patrols[0].id, itemId: w.items[0] })),
		'a comment': sync('anna', 'SetNote', (w) => ({ patrolId: w.patrols[0].id, itemId: w.items[0], note: `${w.mark} igen` })),
		'a report that is parked': sync('anna', 'SetScore', (w) => setScore(w, 9, { patrol: 1 }), { superseded: true }),
		'a status from start and finish': sync('desk', 'SetStatus', (w) => ({ patrolId: w.patrols[1].id, status: 'active' })),
		'a message that is read': phone('anna', (ctx, w) => markMessageRead(ctx, w.messageId)),
		'a station lead’s decision': ask((w) => ({
			type: 'Decide',
			conflictId: w.conflict.id,
			seen: w.conflict.seen,
			choice: { use: 'report', deviceId: w.phones.erik.id }
		})),
		'a station lead’s correction': ask((w) => ({
			type: 'Correct',
			patrolId: w.patrols[0].id,
			itemId: w.items[0],
			baseVersion: 1,
			seen: w.conflict.seen,
			value: 9,
			style: null
		})),
		'the first sync by a station lead after a silence': phone('lo', (ctx) => syncCommands(ctx, [])),
		'the first pack of a station lead after a silence': phone('lo', (ctx) => buildSnapshot(ctx, null))
	};
	testWriters<W>(writers, setup);

	const changes = async (w: World) => {
		const c = schema.changeLog;
		const rows = await db.select({ kind: c.kind, id: c.entityId }).from(c).where(eq(c.competitionId, w.comp.id)).orderBy(c.seq);
		return rows.map((r) => `${r.kind} ${r.id}`);
	};
	const reportsAbout = (patrolId: string) => db.select().from(schema.report).where(eq(schema.report.patrolId, patrolId));

	describe('a sync with several reports', { timeout: 30_000 }, () => {
		/** What syncCommands does, with some of its steps changed. */
		async function batch(w: W, jws: string[], change: (deps: BatchDeps) => Partial<BatchDeps>) {
			const ctx = await letIn(w, w.phones.anna);
			const { device, claims } = ctx;
			const deps = databaseDeps(ctx, new Map(w.items.map((id, i) => [id, { stationId: w.stations[i], mode: 'RANGE' }])));
			const working = { revoked: false, superseded: false, grantExp: claims.exp, grantIat: claims.iat, lastSeq: device.lastSeq };
			return processBatch(
				jws,
				{ deviceId: device.id, publicJwk: device.publicJwk, role: device.role, stations: device.stationIds, ...working },
				{ ...deps, ...change(deps) }
			);
		}
		const two = async (w: W) => [
			await signed(w, w.phones.anna, 'SetScore', setScore(w, 4)),
			await signed(w, w.phones.anna, 'SetScore', setScore(w, 5, { patrol: 1 }))
		];

		it('is answered as the phone’s next request is, when the competition is archived', async () => {
			const w = await setup(await newWorld());
			let n = 0;
			const answer = await batch(w, await two(w), (deps) => ({
				async atomic(fn) {
					if (++n === 2) {
						expect((await reportsAbout(w.patrols[0].id)).map((r) => r.points).sort()).toEqual([15, 4]);
						await db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
						await anonymiseCompetition(withoutAccount(w.comp.id), { kind: 'user', userId: w.owner });
					}
					return deps.atomic!(fn);
				}
			})).catch((e: unknown) => e);
			expect(answer).toMatchObject(UNKNOWN_PHONE);
			expect(await letIn(w, w.phones.anna).catch((e: unknown) => e)).toMatchObject(UNKNOWN_PHONE);
			expect(await reportsAbout(w.patrols[1].id)).toEqual([]);
		});

		it('keeps the ones before one that fails, and nothing of that one, which can be sent again', async () => {
			const w = await setup(await newWorld());
			const jws = await two(w);
			const before = await changes(w);
			let n = 0;
			// The second one's last step fails.
			const failing = batch(w, jws, (deps) => ({
				async finish(...a) {
					if (++n === 2) throw new Error('avbrott');
					return deps.finish(...a);
				}
			}));
			await expect(failing).rejects.toThrow('avbrott');
			expect(await reportsAbout(w.patrols[0].id)).toHaveLength(2);
			expect(await reportsAbout(w.patrols[1].id)).toEqual([]);
			const added = (await changes(w)).slice(before.length);
			expect(added.filter((c) => c === `patrol ${w.patrols[1].id}`)).toEqual([]);
			expect(new Set(added.filter((c) => c.startsWith('score'))).size).toBe(1);
			const again = await syncCommands(await letIn(w, w.phones.anna), jws);
			expect(again.results.map((r) => r.result)).toEqual(['duplicate', 'accepted']);
		});
	});

	describe('a phone', { timeout: 30_000 }, () => {
		it('whose row goes with its station is answered as on its next request, whatever it asks for', async () => {
			const { deleteStation } = await import('./stations.ts');
			const asks = {
				sync: (ctx: Ctx, w: W, jws: string) => syncCommands(ctx, [jws]),
				pack: (ctx: Ctx) => buildSnapshot(ctx, null),
				message: (ctx: Ctx, w: W) => markMessageRead(ctx, w.messageId),
				lead: async (ctx: Ctx, w: W) => {
					const request = {
						v: 1,
						requestId: uuidv7(),
						deviceId: ctx.device.id,
						competitionId: w.comp.id,
						clientNow: new Date().toISOString(),
						type: 'Decide',
						conflictId: uuidv7(),
						seen: 'x',
						choice: { use: 'report', deviceId: ctx.device.id }
					};
					return leadRequest(ctx, await signLeadRequest(w.phones.lea.privateKey, request as never));
				}
			};
			const w = await setup(await newWorld());
			const [station] = await db.insert(schema.station).values({ competitionId: w.comp.id, sort: 3, name: 'Bäcken' }).returning();
			const phone = await join(w, 'Nils', { stationId: station.id });
			const lead = await join(w, 'Lisa', { stationId: station.id, lead: true });
			w.phones.lea = lead;
			const [ctx, leadCtx] = [await letIn(w, phone), await letIn(w, lead)];
			const jws = await signed(w, phone, 'SetScore', setScore(w, 9, { patrol: 1 }));
			expect(await deleteStation(withoutAccount(w.comp.id), station.id)).toBeNull();
			for (const [name, ask] of Object.entries(asks))
				expect(await ask(name === 'lead' ? leadCtx : ctx, w, jws).catch((e: unknown) => e), name).toMatchObject(UNKNOWN_PHONE);
			expect(await reportsAbout(w.patrols[1].id)).toEqual([]);
		});

		it('gets the competition as it is at the pack’s cursor', async () => {
			const w = await setup(await newWorld());
			const ctx = await letIn(w, w.phones.anna);
			const { inCompetition, recordChange } = await import('./inCompetition.ts');
			const rename = (name: string) =>
				inCompetition(
					withoutAccount(w.comp.id),
					async (c) => {
						await c.tx.update(schema.competition).set({ name, backupMode: true }).where(eq(schema.competition.id, c.id));
						recordChange(c, 'competition', c.id);
					},
					{ lock: 'edit' }
				);
			await rename('Nytt namn');
			const pack = await buildSnapshot(ctx, null);
			expect(pack).toMatchObject({ competition: { name: 'Nytt namn' } });
			expect(await buildSnapshot(await letIn(w, w.phones.anna), pack.cursor)).toMatchObject({ unchanged: true });
		});

		it('is asked to try again when the competition can’t be had in time, with the status it knows', async () => {
			const w = await setup(await newWorld());
			const ctx = await letIn(w, w.phones.anna);
			const busy = vi.spyOn(db, 'transaction').mockImplementationOnce(async () => {
				const { error } = await import('@sveltejs/kit');
				return error(503, BUSY);
			});
			try {
				const asked = asPhone(ctx, async () => {});
				await expect(asked).rejects.toMatchObject({ status: 503, body: { message: 'Upptaget, försök igen strax' } });
			} finally {
				busy.mockRestore();
			}
		});
	});

	describe('at the same time', { timeout: 30_000 }, () => {
		it('a station lead’s first sync after a silence, and others who save: all of it is saved', async () => {
			const w = await setup(await newWorld());
			const act = (name: string) => () => writers[name].act(w, async () => {});
			const all = await inTurn(
				holding(w.comp.id),
				act('correcting a score'),
				act('the first sync by a station lead after a silence'),
				act('a report'),
				act('giving the role of station lead'),
				act('removing the role of station lead'),
				act('a message that is read')
			);
			expect(all.map((r) => r.status)).toEqual(all.map(() => 'fulfilled'));
			const [lo] = await db.select().from(schema.device).where(eq(schema.device.id, w.phones.lo.id));
			expect(Date.now() - lo.lastSeenAt!.getTime()).toBeLessThan(60_000);
			const leads = await db
				.select({ id: schema.device.id })
				.from(schema.device)
				.where(and(eq(schema.device.competitionId, w.comp.id), eq(schema.device.isLead, true)));
			expect(leads.map((d) => d.id).sort()).toEqual([w.phones.anna.id, w.phones.lo.id].sort());
		});

		it('joining, and the removal: the code is unknown, as it is afterwards', async () => {
			const w = await newWorld();
			const secret = await invited(w, {});
			const joining = async () => redeemInvite({ secret, displayName: w.mark, publicJwk: (await generateDeviceKey()).publicJwk });
			const [joined] = await inTurn(async (tx) => {
				await holding(w.comp.id)(tx);
				await removePersonalData(tx, w.comp.id);
				await tx.update(schema.competition).set({ status: 'closed', anonymisedAt: new Date() }).where(eq(schema.competition.id, w.comp.id));
			}, joining);
			const unknown = { status: 404, body: { message: 'Inbjudan finns inte eller har ersatts' } };
			expect(joined).toMatchObject({ status: 'rejected', reason: unknown });
			expect(await joining().catch((e: unknown) => e)).toMatchObject(unknown);
		});

		it('joining, and a code that is replaced or goes with its station: the code is unknown', async () => {
			const { deleteStation } = await import('./stations.ts');
			const { rotateInvite } = await import('./invites.ts');
			const { inCompetition } = await import('./inCompetition.ts');
			const ends: ((w: World) => Promise<unknown>)[] = [
				(w) => deleteStation(withoutAccount(w.comp.id), w.stations[0]),
				(w) => inCompetition(withoutAccount(w.comp.id), (c) => rotateInvite(c, w.stations[0], { lead: false }), { lock: 'edit' })
			];
			for (const end of ends) {
				const w = await newWorld();
				const secret = await invited(w, {});
				const joining = async () => redeemInvite({ secret, displayName: w.mark, publicJwk: (await generateDeviceKey()).publicJwk });
				// It is replaced or deleted when the phone's transaction starts.
				const original = db.transaction.bind(db);
				const first = vi.spyOn(db, 'transaction').mockImplementationOnce(async (fn) => {
					await end(w);
					return original(fn);
				});
				const joined = await joining().catch((e: unknown) => e);
				first.mockRestore();
				expect(joined).toMatchObject({ status: 404, body: { message: 'Inbjudan finns inte eller har ersatts' } });
				expect(await db.$count(schema.device, eq(schema.device.competitionId, w.comp.id))).toBe(0);
			}
		});
	});
});
