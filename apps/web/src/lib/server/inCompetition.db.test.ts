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
	const { asSeriesOrganiser, asSeriesSiteAdmin, byRole, waitForAccount, withoutAccount } = await import('./right.ts');
	const { ARCHIVED, BUSY, inCompetition, inEditions, inNewCompetition, lockPatrols, newCompetition, recordChange, unlessArchived } = entry;
	const { holding, inTurn, waitingFor } = await import('./testing/atOnce.ts');
	const { error, fail } = await import('@sveltejs/kit');
	const { asc, eq, inArray, sql } = await import('drizzle-orm');
	const { randomBytes, randomUUID } = await import('node:crypto');
	type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

	const comps: string[] = [];
	const series: string[] = [];
	const users: string[] = [];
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
	async function person(role?: 'owner' | 'hq', competitionId = id) {
		const [u] = await db
			.insert(schema.appUser)
			.values({ memberNo: `t-e-${randomBytes(5).toString('hex')}`, name: 'Påhittad' })
			.returning();
		users.push(u.id);
		if (role) await db.insert(schema.competitionMember).values({ competitionId, userId: u.id, role });
		return u.id;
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
		if (users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, users));
	});

	describe('the entry', () => {
		it('gives the competition as it is under the lock, and what the function returns', async () => {
			const [result] = await inTurn(
				(tx) => tx.update(schema.competition).set({ name: 'Nytt namn' }).where(eq(schema.competition.id, id)),
				() => inCompetition(withoutAccount(id), async (c) => [c.id, c.comp.name], { lock: 'edit' })
			);
			expect(result).toEqual({ status: 'fulfilled', value: [id, 'Nytt namn'] });
		});

		it('refuses a competition that is archived, without calling the function', async () => {
			const old = await archived();
			const fn = vi.fn(async () => {});
			for (const lock of ['share', 'edit', 'alone'] as const)
				await expect(inCompetition(withoutAccount(old), fn, { lock })).rejects.toMatchObject({ status: 409, body: { message: ARCHIVED } });
			expect(fn).not.toHaveBeenCalled();
		});

		it('goes by what is true under the lock when it refuses', async () => {
			const [result] = await inTurn(
				async (tx) => {
					await holding(id)(tx);
					await tx.update(schema.competition).set({ status: 'closed', anonymisedAt: new Date() }).where(eq(schema.competition.id, id));
				},
				() => inCompetition(withoutAccount(id), async () => 'changed')
			);
			expect(result).toMatchObject({ status: 'rejected', reason: { status: 409 } });
		});

		it('lets those in who ask for an archived one', async () => {
			expect(await inCompetition(withoutAccount(await archived()), async (c) => !!c.comp.anonymisedAt, { archived: 'allow' })).toBe(true);
		});

		it('answers 404 for a competition that doesn’t exist', async () => {
			await expect(inCompetition(withoutAccount(randomUUID()), async () => {})).rejects.toMatchObject({ status: 404 });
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
						await expect(inCompetition(withoutAccount(id), fn)).rejects.toMatchObject({ status: 503, body: { message: BUSY } });
					});
				} finally {
					short.mockRestore();
				}
				expect(fn).not.toHaveBeenCalled();
			}
		});

		it('answers 503 when a patrol can’t be had in time', async () => {
			const patrol = await addPatrol(101);
			await db.transaction(async (tx) => {
				await tx.select().from(schema.patrol).where(eq(schema.patrol.id, patrol)).for('update');
				const change = inCompetition(withoutAccount(id), async (c) => {
					await c.tx.execute(sql`select set_config('lock_timeout', '50', true)`);
					await lockPatrols(c, [patrol]);
				});
				await expect(change).rejects.toMatchObject({ status: 503, body: { message: BUSY } });
			});
		});

		it('passes on an error from the function, also one about a lock', async () => {
			const change = inCompetition(withoutAccount(id), async (c) => {
				await c.tx.execute(sql`select set_config('statement_timeout', '50', true)`);
				await c.tx.execute(sql`select pg_sleep(1)`);
			});
			await expect(change).rejects.toMatchObject({ cause: { code: '57014' } });
		});

		it('saves nothing when the function throws', async () => {
			const change = inCompetition(
				withoutAccount(id),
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

	describe('who asks', () => {
		const renameAs = (right: Parameters<typeof inCompetition>[0]) => inCompetition(right, (c) => rename(c, 'Nytt'), { lock: 'edit' });
		const member = (userId: string, roles: ('owner' | 'organiser' | 'hq')[]) => byRole(id, { userId, roles, temporaryAccess: false });

		it('needs one of the roles', async () => {
			const hq = await person('hq');
			await expect(renameAs(member(hq, ['owner', 'organiser']))).rejects.toMatchObject({ status: 403 });
			expect(await nameOf()).toBe('Låstest');
			await renameAs(member(hq, ['owner', 'organiser', 'hq']));
			expect(await nameOf()).toBe('Nytt');
		});

		it('hears that the competition is archived also when the removal took their role', async () => {
			const old = await archived();
			const right = byRole(old, { userId: await person(), roles: ['hq'], temporaryAccess: false });
			await expect(inCompetition(right, async () => {})).rejects.toMatchObject({ status: 409, body: { message: ARCHIVED } });
		});

		it('keeps an account that can be used until the change is saved', async () => {
			const owner = await person('owner');
			await inCompetition(member(owner, ['owner']), async () => {
				const suspension = db.transaction(async (tx) => {
					await tx.execute(sql`select set_config('lock_timeout', '50', true)`);
					await waitForAccount(tx, owner, 'alone');
				});
				await expect(suspension).rejects.toMatchObject({ cause: { code: '55P03' } });
			});
		});

		it('is answered 503 when PostgreSQL ends a deadlock, and nothing is saved', async () => {
			const owner = await person('owner');
			const change = vi.fn(async () => {});
			const [result] = await db.transaction(async (tx) => {
				await waitForAccount(tx, owner, 'alone');
				const [{ pid }] = await tx.execute<{ pid: number }>(sql`select pg_backend_pid() as pid`);
				const entering = Promise.allSettled([inCompetition(member(owner, ['owner']), change)]);
				await expect.poll(() => waitingFor(pid), { interval: 5, timeout: 4000 }).toBe(1);
				await holding(id)(tx);
				return entering;
			});
			expect(result).toMatchObject({ status: 'rejected', reason: { status: 503, body: { message: BUSY } } });
			expect(change).not.toHaveBeenCalled();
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
			const one = inCompetition(withoutAccount(id), hold, { lock: first });
			const pid = await held;
			let entered = false;
			const two = inCompetition(withoutAccount(id), async () => void (entered = true), { lock: second });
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
					withoutAccount(id),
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
			await inCompetition(withoutAccount(id), async (c) => {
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
			await inCompetition(withoutAccount(id), async (c) => {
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
			await inCompetition(withoutAccount(id), async (c) => {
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
			await inCompetition(withoutAccount(id), async (c) => void (kept = c));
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
			const organiser = await person();
			await db.insert(schema.seriesMember).values({ seriesId: s.id, userId: organiser, role: 'organiser' });
			return { id: s.id, editions: ids.toSorted(), right: asSeriesOrganiser(s.id, { id: organiser }) };
		}

		it('come in id order, archived ones too, and each gets its changes', async () => {
			const s = await newSeries({}, { status: 'closed', anonymisedAt: new Date() }, {});
			await inEditions(s.right, async (tx, editions) => {
				expect(editions.map((c) => c.id)).toEqual(s.editions);
				await tx.update(schema.series).set({ name: 'Ny' }).where(eq(schema.series.id, s.id));
				for (const c of editions.toReversed()) recordChange(c, 'competition', c.id);
			});
			for (const e of s.editions) expect(await changes(e)).toEqual([{ seq: 1, kind: 'competition', entityId: e }]);
		});

		it('can be changed by many at once, together with the editions themselves', async () => {
			const s = await newSeries({}, {}, {});
			const all = Array.from({ length: 8 }, () =>
				inEditions(s.right, async (_, editions) => {
					for (const c of editions) recordChange(c, 'competition', c.id);
				})
			);
			const each = s.editions.flatMap((e) =>
				(['share', 'edit', 'alone'] as const).map((lock) => inCompetition(withoutAccount(e), async (c) => recordChange(c, 'competition', e), { lock }))
			);
			expect((await Promise.allSettled([...all, ...each])).filter((r) => r.status === 'rejected')).toEqual([]);
			for (const e of s.editions) expect(await changes(e)).toHaveLength(11);
		});

		it('are changed one by one, except a suspended one, which only a site admin changes', async () => {
			const s = await newSeries({}, { suspendedAt: new Date() }, {});
			const admin = await person();
			await db.insert(schema.siteAdmin).values({ userId: admin, grantedBy: 'cli:test', reason: 'Bara ett test' });
			const suspended = (c: HeldCompetition) => !!c.comp.suspendedAt;
			const renameThose = (right: typeof s.right, which: (c: HeldCompetition) => boolean) =>
				inEditions(
					right,
					async (tx, editions) => {
						await tx.update(schema.series).set({ name: 'Ny serie' }).where(eq(schema.series.id, s.id));
						for (const c of editions) recordChange(c, 'competition', c.id);
						for (const c of editions.filter(which)) await rename(c, 'Ny');
					},
					{ lock: 'edit' }
				);
			const seriesName = async () => (await db.select().from(schema.series).where(eq(schema.series.id, s.id)))[0].name;
			const names = async () => (await Promise.all(s.editions.map(nameOf))).toSorted();

			await expect(renameThose(s.right, () => true)).rejects.toMatchObject({ status: 423 });
			expect([await seriesName(), ...(await names())]).toEqual(['Låsserien', 'Låstest', 'Låstest', 'Låstest']);
			await renameThose(s.right, (c) => !suspended(c));
			expect([await seriesName(), ...(await names())]).toEqual(['Ny serie', 'Låstest', 'Ny', 'Ny']);
			await renameThose(asSeriesSiteAdmin(s.id, { id: admin }), suspended);
			expect(await names()).toEqual(['Ny', 'Ny', 'Ny']);
		});

		it('may be none', async () => {
			expect(await inEditions((await newSeries()).right, async (_, editions) => editions.length)).toBe(0);
		});
	});

	describe('a new competition', () => {
		it('is created and set up in one transaction', async () => {
			const made = await inNewCompetition(
				await person(),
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
			const made = await inCompetition(withoutAccount(id), async (c) => {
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
					await person(),
					async () => other,
					async () => {}
				)
			).rejects.toThrow(created);
			await expect(inCompetition(withoutAccount(id), (c) => newCompetition(c, other))).rejects.toThrow(created);
			const own = inCompetition(withoutAccount(id), async (c) => (await rename(c, 'Ändrad'), newCompetition(c, id)), { lock: 'edit' });
			await expect(own).rejects.toThrow(created);
		});
	});

	it('an action that keeps what was typed answers the refusal its own way, and passes on other errors', async () => {
		const old = await archived();
		const refused = (text: string) => fail(409, { typed: 'kvar', text });
		expect(await unlessArchived(() => inCompetition(withoutAccount(old), async () => 'saved'), refused)).toMatchObject({
			status: 409,
			data: { typed: 'kvar', text: ARCHIVED }
		});
		expect(await unlessArchived(() => inCompetition(withoutAccount(id), async () => 'saved'), refused)).toBe('saved');
		await expect(unlessArchived(async () => error(409, 'Något annat'), refused)).rejects.toMatchObject({ body: { message: 'Något annat' } });
	});

	it('writers say which lock they need, and nothing but the entry makes a handle (checked by the compiler)', () => {
		const any = async (_: HeldCompetition) => {};
		const edits = async (_: HeldCompetition<'edit'>) => {};
		const alone = async (_: HeldCompetition<'alone'>) => {};
		/** Never called: `npm run check` fails when an expected error isn't there. */
		const _compiles = async (tx: Tx) => {
			await inCompetition(withoutAccount(id), any);
			await inCompetition(withoutAccount(id), any, { archived: 'allow' });
			await inCompetition(withoutAccount(id), any, { lock: 'edit' });
			await inCompetition(withoutAccount(id), edits, { lock: 'edit' });
			await inCompetition(withoutAccount(id), edits, { lock: 'alone' });
			await inCompetition(withoutAccount(id), alone, { lock: 'alone' });
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(withoutAccount(id), edits);
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(withoutAccount(id), (c) => edits(c), { lock: 'share' });
			// @ts-expect-error -- needs the lock `edit`
			await inCompetition(withoutAccount(id), (c: HeldCompetition<'edit'>) => edits(c));
			// @ts-expect-error -- needs the lock `alone`
			await inCompetition(withoutAccount(id), (c) => alone(c), { lock: 'edit' });
			// @ts-expect-error -- needs the lock `edit`
			await inEditions(asSeriesOrganiser(id, { id }), async (_, editions) => edits(editions[0]));
			await inEditions(asSeriesOrganiser(id, { id }), async (_, editions) => edits(editions[0]), { lock: 'edit' });
			// @ts-expect-error -- an id says nothing about who asks
			await inCompetition(id, any);
			// @ts-expect-error -- nor does something that looks like a right
			await inCompetition({ competitionId: id }, any);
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
