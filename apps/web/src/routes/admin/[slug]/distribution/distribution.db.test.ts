/**
 * Integration test against the dev/CI database: "Spara fördelning" together with everything else that goes on in the
 * competition. Each change goes through the page or the phone's own sync, and what phones have is read through their
 * own snapshots. All data is invented and removed afterwards.
 */
import { describe, expect, it, vi } from 'vitest';
import type { Snapshot } from '#lib/field/protocol.ts';
import type { World } from '#lib/server/testing/writers.ts';
import { databaseReady, databaseUrl } from '#lib/server/testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));
// Each test makes its own competition, and waits for locks on purpose.
vi.setConfig({ testTimeout: 60_000 });

describe.skipIf(!ok)('the distribution (database)', async () => {
	const { db, schema } = await import('#lib/server/db/index.ts');
	const { and, asc, eq, gt, sql } = await import('drizzle-orm');
	const { latestSeq } = await import('#lib/server/changes.ts');
	const { inCompetition } = await import('#lib/server/inCompetition.ts');
	const { withoutAccount } = await import('#lib/server/right.ts');
	const { createPatrol } = await import('#lib/server/patrols.ts');
	const { randomToken, sha256 } = await import('#lib/server/auth.ts');
	const { redeemInvite } = await import('#lib/server/field/join.ts');
	const { authenticateDevice } = await import('#lib/server/field/device.ts');
	const { syncCommands } = await import('#lib/server/field/commands.ts');
	const { buildSnapshot } = await import('#lib/server/field/snapshot.ts');
	const { generateDeviceKey, signCommand, uuidv7 } = await import('#lib/field/protocol.ts');
	const { pageEvent } = await import('#lib/server/testing/pageEvent.ts');
	const { holding, inTurn } = await import('#lib/server/testing/atOnce.ts');
	const { newWorld, testWriters } = await import('#lib/server/testing/writers.ts');
	const page = await import('./+page.server.ts');
	const stations = await import('../stations/+page.server.ts');

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	type Action = (event: any) => any;
	/* eslint-enable @typescript-eslint/no-explicit-any */
	const press = async (action: Action, w: World, form: Record<string, string>) => action(pageEvent({ slug: w.comp.slug, userId: w.owner, form }));
	const distribute = (w: World, seed = 1) => press(page.actions.save, w, { strategy: 'BALANCED', seed: String(seed) });
	const patrolsOf = (w: World) => db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, w.comp.id)).orderBy(asc(schema.patrol.id));
	const startsOf = async (w: World) => Object.fromEntries((await patrolsOf(w)).map((p) => [p.id, p.startStationId]));
	const by = (w: World) => ({ via: 'organiser' as const, userId: w.organiser });
	const addPatrols = (w: World, n: number) =>
		inCompetition(
			withoutAccount(w.comp.id),
			async (c) => {
				for (let i = 0; i < n; i++) await createPatrol(c, { name: `Extra ${i}`, trackId: w.trackId }, by(w));
			},
			{ lock: 'edit' }
		);
	/** Holds the change counter. */
	const holdingCounter = (w: World) => (tx: Pick<typeof db, 'execute'>) =>
		tx.execute(sql`select 1 from change_seq where competition_id = ${w.comp.id} for update`);

	testWriters(
		{
			'the distribution': {
				act: (w, beforeForm) => page.actions.save(pageEvent({ slug: w.comp.slug, userId: w.owner, form: { strategy: 'BALANCED', seed: '1' }, beforeForm }))
			}
		},
		async (w) => w
	);

	/** A phone at a station (or at the start and finish desk), which has its pack. */
	async function join(w: World, station: number | null) {
		const secret = randomToken(16);
		await db.insert(schema.invite).values({
			competitionId: w.comp.id,
			stationId: station === null ? null : w.stations[station],
			role: station === null ? 'startfinish' : 'station_volunteer',
			secretHash: await sha256(secret)
		});
		const key = await generateDeviceKey();
		const { deviceId, grant } = await redeemInvite({ secret, displayName: 'Funktionär', publicJwk: key.publicJwk });
		const ctx = () =>
			authenticateDevice(new Request(`http://localhost/api/v1/field/${w.comp.slug}/sync`, { headers: { authorization: `Grant ${grant}` } }), w.comp.slug);
		let seq = 0;
		let pack: Snapshot | undefined;
		let cursor: number | null = null;
		const phone = {
			/** Asks for what is new, as the phone does: with its cursor, and it keeps the pack it has when that is unchanged. */
			async pull() {
				const answer = await buildSnapshot(await ctx(), cursor);
				cursor = answer.cursor;
				if (!answer.unchanged) pack = answer;
			},
			starts: () => Object.fromEntries(pack!.patrols.map((p) => [p.id, p.startStationId])),
			scored: () => pack!.scores.map((s) => s.patrolId).sort(),
			report: (patrolId: string) =>
				signCommand(key.privateKey, {
					commandId: uuidv7(),
					deviceId,
					deviceSeq: ++seq,
					clientNow: new Date().toISOString(),
					baseVersion: null,
					prev: null,
					type: 'SetScore',
					payload: { patrolId, itemId: w.items[station!], value: 5, style: null }
				}),
			sync: async (commands: Awaited<ReturnType<typeof signCommand>>[]) => (await syncCommands(await ctx(), commands)).results.map((r) => r.result)
		};
		await phone.pull();
		return phone;
	}

	describe('while phones report', () => {
		it('everything is saved, and every phone gets every patrol’s start', async () => {
			for (let round = 1; round <= 3; round++) {
				const w = await newWorld();
				await addPatrols(w, 22);
				const ids = (await patrolsOf(w)).map((p) => p.id);
				const reporting = await Promise.all([0, 0, 1, 1].map((station) => join(w, station)));
				const phones = [...reporting, await join(w, null)];
				expect(new Set(phones.flatMap((p) => Object.values(p.starts())))).toEqual(new Set([null]));
				// Two phones at each station report half of the patrols each, in batches.
				const batches = await Promise.all(
					reporting.map(async (phone, i) => {
						const mine = ids.filter((_, n) => n % 2 === i % 2).reverse();
						const all = await Promise.all(mine.map((id) => phone.report(id)));
						return [all.slice(0, 4), all.slice(4, 8), all.slice(8)];
					})
				);
				const [answer, ...results] = await Promise.all([
					distribute(w, round),
					...reporting.map(async (phone, i) => {
						const got: string[] = [];
						for (const batch of batches[i]) {
							got.push(...(await phone.sync(batch)));
							await phone.pull();
						}
						return got;
					})
				]);
				expect(answer).toEqual({ saved: 24 });
				expect(results.flat()).toEqual(Array(48).fill('accepted'));
				expect(await db.$count(schema.score, eq(schema.score.competitionId, w.comp.id))).toBe(48);

				const saved = await startsOf(w);
				expect(Object.keys(saved)).toHaveLength(24);
				expect(new Set(Object.values(saved))).toEqual(new Set(w.stations));
				for (const phone of phones) {
					await phone.pull();
					expect(phone.starts()).toEqual(saved);
				}
				for (const phone of reporting) expect(phone.scored()).toEqual([...ids].sort());
			}
		});

		it.each(['the distribution', 'the report'])('%s first: the other one is saved after it', async (first) => {
			const w = await newWorld();
			const phone = await join(w, 0);
			const [, last] = w.patrols;
			const command = await phone.report(last.id);
			const runs = [() => distribute(w), () => phone.sync([command])];
			const answers = await inTurn(holdingCounter(w), ...(first === 'the distribution' ? runs : runs.toReversed()));
			expect(first === 'the distribution' ? answers : answers.toReversed()).toEqual([
				{ status: 'fulfilled', value: { saved: 2 } },
				{ status: 'fulfilled', value: ['accepted'] }
			]);
			await phone.pull();
			expect(phone.starts()).toEqual(await startsOf(w));
			expect(phone.scored()).toEqual([last.id]);
		});
	});

	it('is one change, which a phone that already has its pack hears of', async () => {
		const w = await newWorld();
		const phone = await join(w, 0);
		const before = await latestSeq(w.comp.id);
		await distribute(w);
		const changes = await db
			.select({ kind: schema.changeLog.kind, entityId: schema.changeLog.entityId })
			.from(schema.changeLog)
			.where(and(eq(schema.changeLog.competitionId, w.comp.id), gt(schema.changeLog.seq, before)));
		expect(changes).toEqual([{ kind: 'patrol', entityId: null }]);
		await phone.pull();
		expect(Object.values(phone.starts()).sort()).toEqual([...w.stations].sort());
	});

	describe('uses what is true when it is saved', () => {
		it('a patrol that was just added gets a start', async () => {
			const w = await newWorld();
			const answers = await inTurn(
				holding(w.comp.id),
				() => addPatrols(w, 1),
				() => distribute(w)
			);
			expect(answers[1]).toEqual({ status: 'fulfilled', value: { saved: 3 } });
			expect(Object.values(await startsOf(w))).not.toContain(null);
		});

		it('a patrol that was just removed or has resigned gets none, and one whose start was just locked keeps it', async () => {
			const w = await newWorld();
			await addPatrols(w, 2);
			const [removed, resigned, locked] = await patrolsOf(w);
			const p = schema.patrolWithRemoved;
			const changing = async (tx: Parameters<ReturnType<typeof holding>>[0]) => {
				await holding(w.comp.id)(tx);
				await tx.update(p).set({ removedAt: new Date(), removedVia: 'organiser' }).where(eq(p.id, removed.id));
				await tx.update(p).set({ status: 'resigned' }).where(eq(p.id, resigned.id));
				await tx.update(p).set({ startLocked: true, startStationId: w.stations[1] }).where(eq(p.id, locked.id));
			};
			expect(await inTurn(changing, () => distribute(w))).toEqual([{ status: 'fulfilled', value: { saved: 1 } }]);
			const all = await db.select().from(p).where(eq(p.competitionId, w.comp.id));
			const startOf = (id: string) => all.find((x) => x.id === id)!.startStationId;
			expect([startOf(removed.id), startOf(resigned.id), startOf(locked.id)]).toEqual([null, null, w.stations[1]]);
		});

		it('no patrol starts at a station that was just deleted', async () => {
			const w = await newWorld();
			const answers = await inTurn(
				holding(w.comp.id),
				() => press(stations.actions.delete, w, { id: w.stations[0] }),
				() => distribute(w)
			);
			expect(answers[1]).toEqual({ status: 'fulfilled', value: { saved: 2 } });
			expect(Object.values(await startsOf(w))).toEqual([w.stations[1], w.stations[1]]);
		});
	});

	it('two at once: the last one counts, as a whole', async () => {
		const w = await newWorld();
		await addPatrols(w, 10);
		await distribute(w, 2);
		const wanted = await startsOf(w);
		const answers = await inTurn(
			holding(w.comp.id),
			() => distribute(w, 1),
			() => distribute(w, 2)
		);
		expect(answers.map((a) => a.status)).toEqual(['fulfilled', 'fulfilled']);
		expect(await startsOf(w)).toEqual(wanted);
	});
});
