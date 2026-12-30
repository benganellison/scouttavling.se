/**
 * The field app's sync engine against an in-memory IndexedDB (fake-indexeddb) and a stub server:
 * signing order and the hash chain, an edit chained to an earlier unsent report (baseFrom), conflict
 * and rejection results, and a disconnected phone. All data is invented.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FieldDB, PACK_FORMAT, scoreKey, type OutboxRow, type Pack } from './db.ts';
import { generateDeviceKey, peekJws, sha256b64url, uuidv7, type CommandBody, type CommandResult } from './protocol.ts';
import { AuthError, SyncEngine } from './sync.ts';

const SLUG = 'testtavlingen';
const PATROL = uuidv7();
const ITEM = uuidv7();

async function setup() {
	const db = new FieldDB(`test-${uuidv7()}`);
	const key = await generateDeviceKey();
	await db.grants.put({
		slug: SLUG,
		grant: 'grant-jws',
		deviceId: uuidv7(),
		privateKey: key.privateKey,
		publicJwk: key.publicJwk,
		displayName: 'Testtelefon',
		role: 'station_volunteer',
		stations: [],
		exp: Math.floor(Date.now() / 1000) + 3600,
		nextSeq: 1,
		lastHash: null,
		joinedAt: Date.now(),
		stationId: null
	});
	return db;
}

function scoreRow(over: Partial<OutboxRow> = {}): OutboxRow {
	const commandId = over.commandId ?? uuidv7();
	return {
		commandId,
		slug: SLUG,
		groupId: uuidv7(),
		createdAt: Date.now(),
		type: 'SetScore',
		state: 'pending',
		payload: { patrolId: PATROL, itemId: ITEM, value: 12, style: null },
		baseVersion: null,
		baseFrom: null,
		...over
	};
}

async function localScore(db: FieldDB, commandId: string, value = 12) {
	await db.scores.put({
		key: scoreKey(SLUG, PATROL, ITEM),
		slug: SLUG,
		patrolId: PATROL,
		itemId: ITEM,
		server: null,
		local: { value, style: null, points: value, stylePoints: 0, state: 'active', at: Date.now(), commandId },
		conflict: null,
		problem: null
	});
}

/** A stub server: answers each /sync/commands call with `answer(bodies)`, records what it got. */
function server(answer: (bodies: CommandBody[]) => CommandResult[]) {
	const sent: CommandBody[][] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		if (String(url).endsWith('/sync/commands')) {
			const bodies = (JSON.parse(String(init!.body)) as { commands: string[] }).commands.map((j) => peekJws<CommandBody>(j));
			sent.push(bodies);
			return Response.json({ results: answer(bodies) });
		}
		return Response.json({ unchanged: true, cursor: 0, serverTime: new Date().toISOString() });
	}) as typeof globalThis.fetch;
	return { fetch, sent };
}

/** Accepts one command; after that there is no network. */
const acceptOnly = (commandId: string) => {
	let calls = 0;
	return (async () => {
		if (calls++) throw new TypeError('Failed to fetch');
		return Response.json({ results: [{ commandId, result: 'accepted', version: 2 }] });
	}) as typeof globalThis.fetch;
};

describe('SyncEngine', () => {
	it('signs in order with increasing deviceSeq and a hash chain, and settles accepted reports', async () => {
		const db = await setup();
		const a = scoreRow({ createdAt: 1 });
		const b = scoreRow({ createdAt: 2, payload: { patrolId: PATROL, itemId: uuidv7(), value: 3, style: null } });
		await db.outbox.bulkAdd([a, b]);
		await localScore(db, a.commandId);
		const srv = server((bodies) => bodies.map((c) => ({ commandId: c.commandId, result: 'accepted', version: 1 })));
		await new SyncEngine(db, SLUG, srv.fetch).push();

		const [batch] = srv.sent;
		expect(batch.map((c) => c.commandId)).toEqual([a.commandId, b.commandId]);
		expect(batch.map((c) => c.deviceSeq)).toEqual([1, 2]);
		expect(batch[0].prev).toBeNull();
		const signedA = (await db.outbox.get(a.commandId))!.jws!;
		expect(batch[1].prev).toBe(await sha256b64url(signedA));
		expect((await db.grants.get(SLUG))!.nextSeq).toBe(3);

		const score = await db.scores.get(scoreKey(SLUG, PATROL, ITEM));
		expect(score).toMatchObject({ local: null, conflict: null, server: { points: 12, version: 1, by: 'Testtelefon', mine: true } });
		expect((await db.outbox.get(a.commandId))!.state).toBe('accepted');
	});

	it('an edit of an unsent report waits for it and builds on the version the server gave it', async () => {
		const db = await setup();
		const first = scoreRow({ createdAt: 1 });
		const edit = scoreRow({ createdAt: 2, baseFrom: first.commandId, payload: { patrolId: PATROL, itemId: ITEM, value: 15, style: null } });
		await db.outbox.bulkAdd([first, edit]);
		await localScore(db, edit.commandId, 15);
		// Someone else scored this patrol first: the first report conflicts with server version 5.
		const srv = server((bodies) =>
			bodies.map((c) =>
				c.commandId === first.commandId
					? { commandId: c.commandId, result: 'conflict', server: { points: 8, stylePoints: 0, version: 5, state: 'active' } }
					: { commandId: c.commandId, result: 'accepted', version: 6 }
			)
		);
		await new SyncEngine(db, SLUG, srv.fetch).push();

		expect(srv.sent.map((b) => b.map((c) => c.commandId))).toEqual([[first.commandId], [edit.commandId]]);
		expect(srv.sent[1][0].baseVersion).toBe(5);
		expect((await db.scores.get(scoreKey(SLUG, PATROL, ITEM)))!.server).toMatchObject({ points: 15, version: 6 });
	});

	it('keeps a conflict or a refusal on the score for the volunteer to see', async () => {
		const db = await setup();
		const row = scoreRow();
		await db.outbox.add(row);
		await localScore(db, row.commandId);
		const srv = server((bodies) => bodies.map((c) => ({ commandId: c.commandId, result: 'rejected', reason: 'Tävlingen är avslutad' })));
		await new SyncEngine(db, SLUG, srv.fetch).push();
		expect((await db.scores.get(scoreKey(SLUG, PATROL, ITEM)))!).toMatchObject({ problem: 'Tävlingen är avslutad', local: { value: 12 } });
		expect((await db.outbox.get(row.commandId))!.state).toBe('rejected');
	});

	it('a conflict on the phone goes away when the server says it is decided', async () => {
		const db = await setup();
		const row = scoreRow();
		await db.outbox.add(row);
		await localScore(db, row.commandId);
		const key = scoreKey(SLUG, PATROL, ITEM);
		await db.scores.update(key, { conflict: { points: 8, stylePoints: 0, version: 1, state: 'active' } });
		const pack = (contested: boolean) => ({
			cursor: 1,
			serverTime: new Date().toISOString(),
			scores: [
				{
					patrolId: PATROL,
					itemId: ITEM,
					points: 8,
					stylePoints: 0,
					raw: { value: 8, style: null },
					state: 'active',
					version: 1,
					at: new Date().toISOString(),
					by: 'Anna',
					mine: true,
					contested
				}
			]
		});
		const pull = (contested: boolean) => new SyncEngine(db, SLUG, (async () => Response.json(pack(contested))) as typeof globalThis.fetch).pull();
		await pull(true);
		expect(await db.scores.get(key)).toMatchObject({ conflict: { points: 8 }, local: { value: 12 } });
		await pull(false);
		expect(await db.scores.get(key)).toMatchObject({ conflict: null, local: null, server: { points: 8, by: 'Anna' } });
	});

	describe('the station pack', () => {
		const at = '2026-05-09T10:20:00.000Z';
		const madeAt = '2026-05-09T09:45:00.000Z';
		const score = { patrolId: PATROL, itemId: ITEM, points: 8, stylePoints: 0, raw: { value: 8, style: null }, state: 'active', version: 1, by: 'Anna' };
		/** A server that answers "unchanged" when asked for changes, and records what it was asked. */
		function packServer(pack: object) {
			const asked: string[] = [];
			const fetch = (async (url: string) => {
				asked.push(String(url).split('/snapshot')[1]);
				const base = { cursor: 5, serverTime: new Date().toISOString() };
				return Response.json(String(url).includes('since=') ? { ...base, unchanged: true } : { ...base, unchanged: false, ...pack });
			}) as typeof globalThis.fetch;
			return { fetch, asked };
		}

		it('fetched by an older app: once in full, so an open conflict shows; then only changes, also from an older server', async () => {
			for (const pack of [{ scores: [], conflicts: [] }, { scores: [] }]) {
				const db = await setup();
				await db.packs.put({ slug: SLUG, pack: { scores: [] } as unknown as Pack, cursor: 5, fetchedAt: 0, offsetMs: 0 });
				const srv = packServer(pack);
				const engine = new SyncEngine(db, SLUG, srv.fetch);
				for (let i = 0; i < 3; i++) await engine.pull();
				expect(srv.asked).toEqual(['', '?since=5', '?since=5']);
				expect((await db.packs.get(SLUG))!.format).toBe(PACK_FORMAT);
			}
		});

		it('a score has the time it was reported; what is stored is corrected when only the time or my own report differs', async () => {
			const db = await setup();
			const key = scoreKey(SLUG, PATROL, ITEM);
			const pull = (s: object) => new SyncEngine(db, SLUG, packServer({ scores: [{ ...score, at, mine: true, contested: false, ...s }] }).fetch).pull();
			await pull({});
			expect((await db.scores.get(key))!.server).toMatchObject({ at });
			await db.packs.clear();
			await pull({ madeAt, own: { points: 8, stylePoints: 0, raw: { value: 8, style: null }, at: madeAt } });
			expect((await db.scores.get(key))!.server).toMatchObject({ at: madeAt, own: { points: 8 } });
			await db.packs.clear();
			await pull({ madeAt, own: { points: 6, stylePoints: 0, raw: { value: 6, style: null }, at: madeAt } });
			expect((await db.scores.get(key))!.server).toMatchObject({ points: 8, own: { points: 6 } });
		});

		it('without a score the phone has, since HQ deleted the patrol: its conflict goes too, but nothing the volunteer has not got through', async () => {
			const db = await setup();
			const kinds = ['conflict', 'pending', 'rejected', 'quarantined', 'comment', 'listed'] as const;
			for (const kind of kinds) {
				const patrolId = uuidv7();
				const state = kind === 'comment' || kind === 'listed' ? 'accepted' : kind;
				const row = scoreRow({ state, payload: { patrolId, itemId: ITEM, value: 12, style: null }, groupId: kind });
				await db.outbox.add(row);
				if (kind === 'comment') await db.outbox.add(scoreRow({ type: 'SetNote', payload: { patrolId, itemId: ITEM, note: 'Hej' } }));
				const local = { value: 12, style: null, points: 12, stylePoints: 0, state: 'active' as const, at: 1, commandId: row.commandId };
				const conflict = { points: 8, stylePoints: 0, version: 1, state: 'active' };
				await db.scores.put({ key: scoreKey(SLUG, patrolId, ITEM), slug: SLUG, patrolId, itemId: ITEM, server: null, local, conflict, problem: null });
			}
			const listed = (await db.outbox.where('groupId').equals('listed').first())!.payload.patrolId;
			const pack = { scores: [{ ...score, patrolId: listed, at, mine: true, contested: true }], conflicts: [] };
			await new SyncEngine(db, SLUG, packServer(pack).fetch).pull();
			const left = new Map((await db.scores.toArray()).map((s) => [s.patrolId, s.conflict]));
			const result = Object.fromEntries((await db.outbox.toArray()).filter((o) => o.type === 'SetScore').map((o) => [o.groupId, left.get(o.payload.patrolId)]));
			expect(result).toEqual({
				conflict: undefined,
				pending: null,
				rejected: null,
				quarantined: null,
				comment: null,
				listed: { points: 8, stylePoints: 0, version: 1, state: 'active' }
			});
			expect(await db.outbox.count()).toBe(kinds.length + 1);
		});
	});

	it('a withdrawal that is followed by a new report: the old one is not mine any more when the server has taken it', async () => {
		const db = await setup();
		const gone = scoreRow({ createdAt: 1, type: 'VoidScore', payload: { patrolId: PATROL, itemId: ITEM } });
		const anew = scoreRow({ createdAt: 2, baseFrom: gone.commandId });
		await db.outbox.bulkAdd([gone, anew]);
		await localScore(db, anew.commandId);
		const key = scoreKey(SLUG, PATROL, ITEM);
		const raw = { value: 5, style: null };
		const server = { points: 5, stylePoints: 0, raw, state: 'active' as const, version: 1, at: 'x', by: 'Testtelefon', mine: true };
		await db.scores.update(key, { server: { ...server, own: { points: 5, stylePoints: 0, raw, at: 'x' } } });
		const srv = acceptOnly(gone.commandId);
		await new SyncEngine(db, SLUG, srv).push().catch(() => {});
		const row = (await db.scores.get(key))!;
		expect(row.local).toMatchObject({ commandId: anew.commandId });
		expect(row.server).toMatchObject({ mine: false });
		expect(row.server!.own).toBeUndefined();
	});

	it('a disconnected phone gets an AuthError with a message for the volunteer, and the report stays', async () => {
		const db = await setup();
		const row = scoreRow();
		await db.outbox.add(row);
		const fetch = (async () => Response.json({ message: 'grant_revoked' }, { status: 401 })) as typeof globalThis.fetch;
		const err = await new SyncEngine(db, SLUG, fetch).run().catch((e) => e);
		expect(err).toBeInstanceOf(AuthError);
		expect(err.message).toMatch(/inte längre kopplad/);
		expect((await db.outbox.get(row.commandId))!.state).toBe('pending');
	});
});
