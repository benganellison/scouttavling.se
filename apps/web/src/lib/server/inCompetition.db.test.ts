/**
 * Integration test against the dev/CI database: the one entry for changes in a competition (inCompetition.ts),
 * its locks and the changes it records. All data is invented and removed afterwards.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HeldCompetition, Lock } from './inCompetition.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('changes in a competition (database)', { timeout: 30_000 }, async () => {
	const { db, schema } = await import('./db/index.ts');
	const entry = await import('./inCompetition.ts');
	const { ARCHIVED, BUSY, inCompetition, inEditions, inNewCompetition, lockPatrols, newCompetition, recordChange, unlessArchived } = entry;
	const { holding, inTurn, waitingFor } = await import('./testing/atOnce.ts');
	const { error, fail } = await import('@sveltejs/kit');
	const { asc, eq, inArray, sql } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');
	type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

	const comps: string[] = [];
	const series: string[] = [];
	let id: string;
	const values = (over: Partial<typeof schema.competition.$inferInsert> = {}) => ({
		slug: `entry-${randomBytes(5).toString('hex')}`,
		name: 'Låstest',
		startDate: '2099-05-15',
		endDate: '2099-05-15',
		patrolCodeKey: 'k',
		...over
	});
	async function create(over: Partial<typeof schema.competition.$inferInsert> = {}, q: Tx | typeof db = db) {
		const [c] = await q.insert(schema.competition).values(values(over)).returning();
		comps.push(c.id);
		return c.id;
	}
	const archived = () => create({ status: 'closed', anonymisedAt: new Date() });
	const addPatrol = async (number: number, competitionId = id) =>
		(await db.insert(schema.patrolWithRemoved).values({ competitionId, number, name: 'Påhittade' }).returning())[0].id;
	const changes = (competitionId = id) =>
		db
			.select({ seq: schema.changeLog.seq, kind: schema.changeLog.kind, entityId: schema.changeLog.entityId })
			.from(schema.changeLog)
			.where(eq(schema.changeLog.competitionId, competitionId))
			.orderBy(asc(schema.changeLog.seq));
	const nameOf = async (competitionId = id) => (await db.select().from(schema.competition).where(eq(schema.competition.id, competitionId)))[0].name;
	const rename = (c: HeldCompetition<'edit'>, name: string) => c.tx.update(schema.competition).set({ name }).where(eq(schema.competition.id, c.id));

	beforeEach(async () => {
		id = await create();
	});
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
		if (series.length) await db.delete(schema.series).where(inArray(schema.series.id, series));
	});

	describe('the entry', () => {
		it('gives the competition as it is under the lock, and what the function returns', async () => {
			const [result] = await inTurn(
				(tx) => tx.update(schema.competition).set({ name: 'Nytt namn' }).where(eq(schema.competition.id, id)),
				() => inCompetition(id, async (c) => [c.id, c.comp.name], { lock: 'edit' })
			);
			expect(result).toEqual({ status: 'fulfilled', value: [id, 'Nytt namn'] });
		});

		it('refuses a competition that is archived, without calling the function', async () => {
			const old = await archived();
			const fn = vi.fn(async () => {});
			for (const lock of ['share', 'edit', 'alone'] as const)
				await expect(inCompetition(old, fn, { lock })).rejects.toMatchObject({ status: 409, body: { message: ARCHIVED } });
			expect(fn).not.toHaveBeenCalled();
		});

		it('goes by what is true under the lock when it refuses', async () => {
			const [result] = await inTurn(
				async (tx) => {
					await holding(id)(tx);
					await tx.update(schema.competition).set({ status: 'closed', anonymisedAt: new Date() }).where(eq(schema.competition.id, id));
				},
				() => inCompetition(id, async () => 'changed')
			);
			expect(result).toMatchObject({ status: 'rejected', reason: { status: 409 } });
		});

		it('lets those in who ask for an archived one', async () => {
			expect(await inCompetition(await archived(), async (c) => !!c.comp.anonymisedAt, { archived: 'allow' })).toBe(true);
		});

		it('answers 404 for a competition that doesn’t exist', async () => {
			await expect(inCompetition(randomUUID(), async () => {})).rejects.toMatchObject({ status: 404 });
		});

		it('answers 503 when the competition can’t be had in time, and saves nothing', async () => {
			for (const limit of ['lock_timeout', 'statement_timeout']) {
				const original = db.transaction.bind(db);
				// The same limit as in the app, but shorter.
				const short = vi.spyOn(db, 'transaction').mockImplementationOnce((fn) =>
					original(async (tx) => {
						await tx.execute(sql`select set_config(${limit}, '50', true)`);
						return fn(tx);
					})
				);
				const fn = vi.fn(async () => {});
				try {
					await original(async (tx) => {
						await holding(id)(tx);
						await expect(inCompetition(id, fn)).rejects.toMatchObject({ status: 503, body: { message: BUSY } });
					});
				} finally {
					short.mockRestore();
				}
				expect(fn).not.toHaveBeenCalled();
			}
		});

		it('passes on an error from the function, also one about a lock', async () => {
			const change = inCompetition(id, async (c) => {
				await c.tx.execute(sql`select set_config('statement_timeout', '50', true)`);
				await c.tx.execute(sql`select pg_sleep(1)`);
			});
			await expect(change).rejects.toMatchObject({ cause: { code: '57014' } });
		});

		it('saves nothing when the function throws', async () => {
			const change = inCompetition(
				id,
				async (c) => {
					await rename(c, 'Ångrat');
					recordChange(c, 'competition', id);
					throw new Error('stop');
				},
				{ lock: 'edit' }
			);
			await expect(change).rejects.toThrow('stop');
			expect([await nameOf(), await changes()]).toEqual(['Låstest', []]);
		});
	});

	describe('locks', () => {
		/** Whether somebody who asks for `second` waits while `first` is held. */
		async function waits(first: Lock, second: Lock): Promise<boolean> {
			let release!: () => void;
			const released = new Promise<void>((r) => (release = r));
			let holds!: (pid: number) => void;
			const held = new Promise<number>((r) => (holds = r));
			const hold = async (c: HeldCompetition) => {
				const [{ pid }] = await c.tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
				holds(pid);
				await released;
			};
			const one = inCompetition(id, hold, { lock: first });
			const pid = await held;
			let entered = false;
			const two = inCompetition(id, async () => void (entered = true), { lock: second });
			await expect.poll(async () => entered || (await waitingFor(pid)) > 0, { interval: 5, timeout: 4000 }).toBe(true);
			const waited = !entered;
			release();
			await Promise.all([one, two]);
			return waited;
		}

		it.each([
			['share', 'share', false],
			['share', 'edit', false],
			['edit', 'share', false],
			['edit', 'edit', true],
			['share', 'alone', true],
			['edit', 'alone', true],
			['alone', 'share', true],
			['alone', 'edit', true],
			['alone', 'alone', true]
		] as const)('while one has %s, another who wants %s waits: %s', async (first, second, expected) => {
			expect(await waits(first, second)).toBe(expected);
		});

		it('all of them at once, each recording changes, go through', async () => {
			const locks = Array.from({ length: 5 }, () => ['share', 'edit', 'alone'] as const).flat();
			const patrols = await Promise.all([1, 2, 3, 4].map((n) => addPatrol(n)));
			const run = (lock: Lock, i: number) =>
				inCompetition(
					id,
					async (c) => {
						recordChange(c, 'competition', id);
						await lockPatrols(c, i % 2 ? patrols : patrols.toReversed());
						recordChange(c, 'patrol', null);
					},
					{ lock }
				);
			const failures = (await Promise.allSettled(locks.map(run))).filter((r) => r.status === 'rejected');
			expect(failures).toEqual([]);
			expect((await changes()).map((c) => c.seq)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
		});

		it('of patrols are taken in id order: those asked for, or all, and only the competition’s own', async () => {
			const other = await addPatrol(1, await create());
			const ids = await Promise.all([1, 2, 3].map((n) => addPatrol(n)));
			await db.execute(sql`update patrol set removed_at = now() where id = ${ids[0]}`);
			const sorted = ids.toSorted();
			await inCompetition(id, async (c) => {
				const got = async (which?: string[]) => (await lockPatrols(c, which)).map((p) => p.id);
				expect(await got()).toEqual(sorted);
				expect(await got([sorted[2], other, sorted[0]])).toEqual([sorted[0], sorted[2]]);
				expect(await got([])).toEqual([]);
			});
		});
	});

	describe('recorded changes', () => {
		it('are saved last and once each, in the order they were noted', async () => {
			const patrol = randomUUID();
			await inCompetition(id, async (c) => {
				recordChange(c, 'patrol', patrol);
				recordChange(c, 'score', patrol);
				recordChange(c, 'patrol', patrol);
				recordChange(c, 'patrol');
				expect(await c.tx.$count(schema.changeLog, eq(schema.changeLog.competitionId, id))).toBe(0);
			});
			expect(await changes()).toEqual([
				{ seq: 1, kind: 'patrol', entityId: patrol },
				{ seq: 2, kind: 'score', entityId: patrol },
				{ seq: 3, kind: 'patrol', entityId: null }
			]);
		});

		it('wake those who listen, one hint for each', async () => {
			const { default: postgres } = await import('postgres');
			const listener = postgres(URL_!, { max: 1 });
			const heard: unknown[] = [];
			await listener.listen('changes', (hint) => {
				const it = JSON.parse(hint) as { c: string };
				if (it.c === id) heard.push(it);
			});
			await inCompetition(id, async (c) => {
				recordChange(c, 'station', randomUUID());
				recordChange(c, 'device');
			});
			await expect
				.poll(() => heard)
				.toEqual([
					{ c: id, k: 'station', s: 1 },
					{ c: id, k: 'device', s: 2 }
				]);
			await listener.end();
		});

		it('can’t be noted when the transaction has ended', async () => {
			let kept!: HeldCompetition;
			await inCompetition(id, async (c) => void (kept = c));
			expect(() => recordChange(kept, 'patrol')).toThrow('This handle');
			expect(() => kept.tx).toThrow('This handle');
		});
	});

	describe('several editions', () => {
		async function newSeries(...editions: Partial<typeof schema.competition.$inferInsert>[]) {
			const [s] = await db
				.insert(schema.series)
				.values({ slug: `entry-${randomBytes(5).toString('hex')}`, name: 'Låsserien' })
				.returning();
			series.push(s.id);
			const ids: string[] = [];
			for (const e of editions) ids.push(await create({ ...e, seriesId: s.id }));
			return { id: s.id, editions: ids.toSorted() };
		}

		it('come in id order, archived ones too, and each gets its changes', async () => {
			const s = await newSeries({}, { status: 'closed', anonymisedAt: new Date() }, {});
			await inEditions(s.id, async (tx, editions) => {
				expect(editions.map((c) => c.id)).toEqual(s.editions);
				await tx.update(schema.series).set({ name: 'Ny' }).where(eq(schema.series.id, s.id));
				for (const c of editions.toReversed()) recordChange(c, 'competition', c.id);
			});
			for (const e of s.editions) expect(await changes(e)).toEqual([{ seq: 1, kind: 'competition', entityId: e }]);
		});

		it('can be changed by many at once, together with the editions themselves', async () => {
			const s = await newSeries({}, {}, {});
			const all = Array.from({ length: 8 }, () =>
				inEditions(s.id, async (_, editions) => {
					for (const c of editions) recordChange(c, 'competition', c.id);
				})
			);
			const each = s.editions.flatMap((e) =>
				(['share', 'edit', 'alone'] as const).map((lock) => inCompetition(e, async (c) => recordChange(c, 'competition', e), { lock }))
			);
			expect((await Promise.allSettled([...all, ...each])).filter((r) => r.status === 'rejected')).toEqual([]);
			for (const e of s.editions) expect(await changes(e)).toHaveLength(11);
		});

		it('may be none', async () => {
			expect(await inEditions((await newSeries()).id, async (_, editions) => editions.length)).toBe(0);
		});
	});

	describe('a new competition', () => {
		it('is created and set up in one transaction', async () => {
			const made = await inNewCompetition(
				(tx) => create({}, tx),
				async (c) => {
					await rename(c, 'Ny');
					recordChange(c, 'competition', c.id);
					return c.id;
				}
			);
			expect([await nameOf(made), (await changes(made)).length]).toEqual(['Ny', 1]);
		});

		it('can be created from another, and both get their changes', async () => {
			const made = await inCompetition(id, async (c) => {
				const next = await newCompetition(c, await create({}, c.tx));
				recordChange(next, 'competition', next.id);
				recordChange(c, 'competition', c.id);
				return next.id;
			});
			expect([(await changes(made)).length, (await changes()).length]).toEqual([1, 1]);
		});

		it('is not one that was there before, or that is held already', async () => {
			const other = await create();
			const created = 'was not created in this transaction';
			await expect(
				inNewCompetition(
					async () => other,
					async () => {}
				)
			).rejects.toThrow(created);
			await expect(inCompetition(id, (c) => newCompetition(c, other))).rejects.toThrow(created);
			const own = inCompetition(id, async (c) => (await rename(c, 'Ändrad'), newCompetition(c, id)), { lock: 'edit' });
			await expect(own).rejects.toThrow(created);
		});
	});

	it('an action that keeps what was typed answers the refusal its own way, and passes on other errors', async () => {
		const old = await archived();
		const refused = (text: string) => fail(409, { typed: 'kvar', text });
		expect(await unlessArchived(() => inCompetition(old, async () => 'saved'), refused)).toMatchObject({
			status: 409,
			data: { typed: 'kvar', text: ARCHIVED }
		});
		expect(await unlessArchived(() => inCompetition(id, async () => 'saved'), refused)).toBe('saved');
		await expect(unlessArchived(async () => error(409, 'Något annat'), refused)).rejects.toMatchObject({ body: { message: 'Något annat' } });
	});

	it('writers say which lock they need, and nothing but the entry makes a handle (checked by the compiler)', () => {
		const any = async (_: HeldCompetition) => {};
		const edits = async (_: HeldCompetition<'edit'>) => {};
		const alone = async (_: HeldCompetition<'alone'>) => {};
		/** Never called: `npm run check` fails when an expected error isn't there. */
		const _compiles = async (tx: Tx) => {
			await inCompetition(id, any);
			await inCompetition(id, any, { archived: 'allow' });
			await inCompetition(id, any, { lock: 'edit' });
			await inCompetition(id, edits, { lock: 'edit' });
			await inCompetition(id, edits, { lock: 'alone' });
			await inCompetition(id, alone, { lock: 'alone' });
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(id, edits);
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(id, (c) => edits(c), { lock: 'share' });
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(id, (c: HeldCompetition<'edit'>) => edits(c));
			// @ts-expect-error -- needs the lock `alone`
			await inCompetition(id, (c) => alone(c), { lock: 'edit' });
			// @ts-expect-error -- needs the lock `edit`
			await inEditions(id, async (_, editions) => edits(editions[0]));
			// @ts-expect-error -- a transaction is no handle
			recordChange(tx, 'patrol');
			const lookalike = { tx, id, comp: {} as HeldCompetition['comp'], lock: 'alone' as const };
			// @ts-expect-error -- nor is something that looks like one
			await any(lookalike);
			// @ts-expect-error -- and its class is not to be had
			void entry.Held;
		};
		expect(_compiles).toBeTypeOf('function');
	});
});
