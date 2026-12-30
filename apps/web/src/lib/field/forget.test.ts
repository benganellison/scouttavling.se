/** Forgetting a competition, also while a sync is under way. Invented data, in-memory IndexedDB. */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FieldDB, scoreKey, type GrantRow, type Pack } from './db.ts';
import { forgetCompetition, forgetLeftovers } from './forget.ts';
import { uuidv7 } from './protocol.ts';
import { SyncEngine } from './sync.ts';

const SLUG = 'testtavlingen';
const OTHER = 'andratavlingen';
const PATROL = uuidv7();
const ITEM = uuidv7();

const pack = (cursor = 5) =>
	({
		cursor,
		serverTime: new Date().toISOString(),
		items: [],
		patrols: [{ id: PATROL, number: 101, name: 'Testpatrullen' }],
		scores: [
			{
				patrolId: PATROL,
				itemId: ITEM,
				points: 3,
				stylePoints: 0,
				raw: { value: 3, style: null },
				state: 'active',
				version: 1,
				at: new Date().toISOString(),
				by: 'Test'
			}
		]
	}) as unknown as Pack;

const join = (db: FieldDB, slug: string, grant = 'grant-1') =>
	db.grants.put({ slug, grant, deviceId: uuidv7(), displayName: 'Testtelefon', nextSeq: 1, lastHash: null } as unknown as GrantRow);

const newDb = () => new FieldDB(`test-${uuidv7()}`);
const store = (db: FieldDB, slug: string) => db.packs.put({ slug, pack: pack(), cursor: 5, fetchedAt: Date.now(), offsetMs: 0 });

/** A pull whose answer arrives only after `meanwhile` has happened on the phone. */
const pullDuring = (db: FieldDB, meanwhile: () => Promise<unknown>) =>
	new SyncEngine(db, SLUG, (async () => {
		await meanwhile();
		return Response.json(pack());
	}) as typeof globalThis.fetch).pull();

describe('forgetting a competition', () => {
	it('during a pull: the answer does not bring the patrol list or the scores back', async () => {
		const db = newDb();
		await join(db, SLUG);
		await pullDuring(db, () => forgetCompetition(db, SLUG, { keepUnsent: false }));
		expect(await db.packs.count()).toBe(0);
		expect(await db.scores.count()).toBe(0);
	});

	it('joined again during a pull: the answer to the old grant is not stored', async () => {
		const db = newDb();
		await join(db, SLUG);
		await pullDuring(db, () => join(db, SLUG, 'grant-2'));
		expect(await db.packs.count()).toBe(0);
	});

	it('an undisturbed pull is stored', async () => {
		const db = newDb();
		await join(db, SLUG);
		await pullDuring(db, async () => {});
		expect((await db.packs.get(SLUG))?.pack.patrols).toHaveLength(1);
		expect(await db.scores.get(scoreKey(SLUG, PATROL, ITEM))).toBeDefined();
	});

	it('leftovers without a grant go, and a competition the phone has joined stays', async () => {
		const db = newDb();
		await store(db, SLUG);
		await db.scores.put({
			key: scoreKey(SLUG, PATROL, ITEM),
			slug: SLUG,
			patrolId: PATROL,
			itemId: ITEM,
			server: null,
			local: null,
			conflict: null,
			problem: null
		});
		await join(db, OTHER);
		await store(db, OTHER);
		await forgetLeftovers(db);
		expect(await db.packs.toCollection().primaryKeys()).toEqual([OTHER]);
		expect(await db.scores.count()).toBe(0);
	});
});
