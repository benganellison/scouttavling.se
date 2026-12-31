/**
 * The volunteer's own reports on the phone, through PhoneReports and ReportView, against an in-memory
 * IndexedDB (fake-indexeddb). Where a report has been sent, the real sync engine sends it to a stub
 * server. All data is invented.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FieldDB, scoreKey, type OutboxRow, type ServerScore } from './db.ts';
import { generateDeviceKey, peekJws, uuidv7, type CommandBody, type CommandResult, type PackConflict, type Snapshot } from './protocol.ts';
import { PhoneReports, ReportView, type ReportSync } from './reports.ts';
import { SyncEngine } from './sync.ts';

const SLUG = 'testtavlingen';
const PATROL = uuidv7();
/** 0–20 points without style, 0–20 with style 0–5, and a count worth 2 points each. */
const PLAIN = uuidv7();
const STYLED = uuidv7();
const COUNT = uuidv7();
const ITEMS = [PLAIN, STYLED, COUNT];
const STATION = uuidv7();
const OFFSET_MS = 90_000;

type Answer = (c: CommandBody) => CommandResult;
const accept =
	(version = 1): Answer =>
	(c) => ({ commandId: c.commandId, result: 'accepted', version });
const refuse: Answer = (c) => ({ commandId: c.commandId, result: 'rejected', reason: 'Tävlingen är avslutad' });
const quarantine: Answer = (c) => ({ commandId: c.commandId, result: 'quarantined', reason: 'grant_revoked' });
const differ: Answer = (c) => ({ commandId: c.commandId, result: 'conflict', server: { points: 8, stylePoints: 0, version: 5, state: 'active' } });

/** A joined phone with a station pack. `send` is one round of the sync engine; `sent` is what the server got. */
async function phone() {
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
	const item = { stationId: STATION, mode: 'RANGE', min: 0, max: 20, styleEnabled: false, styleMin: 0, styleMax: 5, countsForTiebreak: true };
	const pack = {
		items: [
			{ ...item, id: PLAIN, name: 'Knopar' },
			{ ...item, id: STYLED, name: 'Eldning', styleEnabled: true },
			{ ...item, id: COUNT, name: 'Kottar', mode: 'COUNT', countMultiplier: 2 }
		],
		patrols: [{ id: PATROL, number: 12, name: 'Vargarna', status: 'registered' }],
		scores: []
	} as unknown as Snapshot;
	await db.packs.put({ slug: SLUG, pack, cursor: 1, fetchedAt: Date.now(), offsetMs: OFFSET_MS });

	const clock = { now: Date.now() };
	const reports = new PhoneReports(db, SLUG, () => (clock.now += 1000));
	const sent: CommandBody[] = [];
	return {
		db,
		clock,
		reports,
		sent,
		async send(answer: Answer) {
			const fetch = (async (_url: string, init?: RequestInit) => {
				const bodies = (JSON.parse(String(init!.body)) as { commands: string[] }).commands.map((j) => peekJws<CommandBody>(j));
				sent.push(...bodies);
				return Response.json({ results: bodies.map(answer) });
			}) as typeof globalThis.fetch;
			await new SyncEngine(db, SLUG, fetch).push();
		},
		/** Signs what is waiting, but the network fails: the phone can't know whether the server got it. */
		async sendWithoutAnswer() {
			const fetch = (async () => {
				throw new TypeError('Failed to fetch');
			}) as typeof globalThis.fetch;
			await new SyncEngine(db, SLUG, fetch).push().catch(() => {});
		},
		async view() {
			const [scores, outbox, statuses, packRow] = await Promise.all([db.scores.toArray(), db.outbox.toArray(), db.statuses.toArray(), db.packs.get(SLUG)]);
			const { conflicts, items, patrols } = packRow?.pack ?? {};
			return new ReportView({ slug: SLUG, displayName: 'Testtelefon', scores, outbox, statuses, conflicts, items, patrols });
		},
		/** What the last pull said about conflicts. */
		async listed(...conflicts: PackConflict[]) {
			const row = (await db.packs.get(SLUG))!;
			await db.packs.put({ ...row, pack: { ...row.pack, conflicts } });
		},
		async score(itemId = PLAIN) {
			return (await this.view()).score(PATROL, itemId);
		},
		waiting: () => db.outbox.where('[slug+state]').equals([SLUG, 'pending']).sortBy('createdAt'),
		/** A score the phone got from the server. */
		fromServer: (over: Partial<ServerScore>, itemId = PLAIN) =>
			db.scores.put({
				key: scoreKey(SLUG, PATROL, itemId),
				slug: SLUG,
				patrolId: PATROL,
				itemId,
				server: {
					points: 8,
					stylePoints: 0,
					raw: { value: 8, style: null },
					state: 'active',
					version: 3,
					at: new Date().toISOString(),
					by: 'Anna',
					mine: false,
					...over
				},
				local: null,
				conflict: null,
				problem: null
			})
	};
}

const plain = (value: number) => [{ itemId: PLAIN, value, style: null }];

describe('the state of a report', () => {
	it('waiting, then sent', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		expect(await p.score()).toMatchObject({ points: 12, sync: 'pending', by: 'Testtelefon', version: null });
		await p.sendWithoutAnswer();
		expect(await p.score()).toMatchObject({ points: 12, sync: 'pending' });
		await p.send(accept(4));
		expect(await p.score()).toMatchObject({ points: 12, sync: 'synced', by: 'Testtelefon', version: 4 });
		expect((await p.view()).pendingCount).toBe(0);
	});

	it.each([
		['refused', refuse, 'problem', { conflictCount: 0, rejectedCount: 1 }],
		['quarantined', quarantine, 'review', { conflictCount: 0, rejectedCount: 0 }],
		['in conflict', differ, 'conflict', { conflictCount: 1, rejectedCount: 0 }]
	] as const)('%s: still shows what the volunteer reported', async (_name, answer, sync, counts) => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(answer);
		expect(await p.score()).toMatchObject({ points: 12, sync });
		const view = await p.view();
		expect(view).toMatchObject({ pendingCount: 0, ...counts });
		expect(view.stationReport(PATROL, [PLAIN])).toMatchObject({ sync, mine: true, result: { total: 12 } });
	});

	it("shows somebody else's score as sent, and not as mine", async () => {
		const p = await phone();
		await p.fromServer({});
		expect(await p.score()).toMatchObject({ points: 8, by: 'Anna', sync: 'synced' });
		expect((await p.view()).stationReport(PATROL, [PLAIN])).toMatchObject({ mine: false });
	});

	it('nothing reported: nothing to show', async () => {
		const p = await phone();
		const view = await p.view();
		expect(view.score(PATROL, PLAIN)).toBeNull();
		expect(view.stationResult(PATROL, ITEMS)).toBeNull();
		expect(view.stationResult(PATROL, [])).toBeNull();
		expect(view.stationReport(PATROL, ITEMS)).toBeNull();
	});

	it("a station's result needs every item, adds them up, and has the state and time of the worst and latest", async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(accept());
		expect((await p.view()).stationResult(PATROL, [PLAIN, STYLED])).toBeNull();
		expect((await p.view()).stationReport(PATROL, [PLAIN, STYLED])).toBeNull();
		await p.reports.save(PATROL, [{ itemId: STYLED, value: 10, style: 3 }]);
		const result = (await p.view()).stationResult(PATROL, [PLAIN, STYLED]);
		expect(result).toMatchObject({ points: 22, style: 3, total: 25, sync: 'pending', at: (await p.score(STYLED))!.at });
		expect((await p.view()).stationResult(PATROL, [PLAIN])).toMatchObject({ total: 12, sync: 'synced' });
	});

	it.each([
		['synced', 'pending'],
		['pending', 'review'],
		['review', 'problem'],
		['problem', 'conflict']
	] as const)('a station with one item %s and one %s shows the latter, in either order', async (milder, worse) => {
		const p = await phone();
		const answers = { synced: accept(), review: quarantine, problem: refuse, conflict: differ };
		const report = async (itemId: string, state: ReportSync) => {
			await p.reports.save(PATROL, [{ itemId, value: 2, style: null }]);
			if (state !== 'pending') await p.send(answers[state]);
		};
		// Sending takes everything that waits, so the one that is to stay waiting is saved last.
		if (milder === 'pending') {
			await report(COUNT, worse);
			await report(PLAIN, milder);
		} else {
			await report(PLAIN, milder);
			await report(COUNT, worse);
		}
		const view = await p.view();
		expect(view.stationResult(PATROL, [PLAIN, COUNT])!.sync).toBe(worse);
		expect(view.stationResult(PATROL, [COUNT, PLAIN])!.sync).toBe(worse);
	});

	it("a station's time and name are those of the latest item, in either order", async () => {
		const p = await phone();
		await p.fromServer({ at: '2026-05-09T10:00:00.000Z', by: 'Anna' }, PLAIN);
		await p.fromServer({ at: '2026-05-09T11:00:00.000Z', by: 'Bo' }, COUNT);
		const at = Date.parse('2026-05-09T11:00:00.000Z');
		const view = await p.view();
		for (const items of [
			[PLAIN, COUNT],
			[COUNT, PLAIN]
		]) {
			expect(view.stationResult(PATROL, items)).toMatchObject({ at, by: 'Bo' });
			expect(view.stationReport(PATROL, items)).toMatchObject({ at });
		}
	});

	it("a sent report is this phone's to change or take back", async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(accept());
		expect((await p.view()).stationReport(PATROL, [PLAIN])).toMatchObject({ mine: true, sync: 'synced' });
	});

	it('a refusal is shown also when the station has no complete result', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(refuse);
		expect((await p.view()).stationReport(PATROL, [PLAIN, COUNT])).toMatchObject({ result: null, sync: 'problem', problem: 'Tävlingen är avslutad' });
	});

	it('a conflict on one item outranks a refusal on another, and both can be read', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [...plain(12), { itemId: COUNT, value: 2, style: null }]);
		await p.send((c) => ((c.payload as { itemId: string }).itemId === PLAIN ? refuse(c) : differ(c)));
		expect((await p.view()).stationReport(PATROL, [PLAIN, COUNT])).toMatchObject({
			sync: 'conflict',
			conflict: { points: 8, version: 5 },
			problem: 'Tävlingen är avslutad'
		});
	});
});

describe('save', () => {
	it('several items are one report: one group, one command each, in order', async () => {
		const p = await phone();
		const groupId = await p.reports.save(PATROL, [
			{ itemId: PLAIN, value: 12, style: null, note: 'Bra samarbete' },
			{ itemId: STYLED, value: 10, style: 3, note: '' },
			{ itemId: COUNT, value: 4, style: null }
		]);
		expect(await p.view()).toMatchObject({ pendingCount: 1 });
		expect((await p.waiting()).every((r) => r.groupId === groupId)).toBe(true);
		expect(await p.score(COUNT)).toMatchObject({ points: 8, raw: { value: 4 } });
		await p.send(accept());
		expect(p.sent.map((c) => c.payload)).toEqual([
			{ patrolId: PATROL, itemId: PLAIN, value: 12, style: null, note: 'Bra samarbete' },
			{ patrolId: PATROL, itemId: STYLED, value: 10, style: 3 },
			{ patrolId: PATROL, itemId: COUNT, value: 4, style: null }
		]);
	});

	it('leaves out style points where the item has none', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [{ itemId: PLAIN, value: 12, style: 4 }]);
		expect(await p.score()).toMatchObject({ stylePoints: 0, raw: { value: 12, style: null } });
		expect((await p.waiting())[0].payload.style).toBeNull();
	});

	it("uses the server's time, not the phone's", async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		const at = p.clock.now + OFFSET_MS;
		expect((await p.score())!.at).toBe(at);
		await p.send(accept());
		expect(p.sent[0].clientNow).toBe(new Date(at).toISOString());
	});

	it.each([
		['an unknown item', { itemId: uuidv7(), value: 1, style: null }, 'Okänt moment'],
		['a value the item does not allow', { itemId: STYLED, value: 99, style: 3 }, /./]
	])('%s: nothing at all is saved', async (_name, bad, message) => {
		const p = await phone();
		await expect(p.reports.save(PATROL, [...plain(12), bad])).rejects.toThrow(message);
		expect(await p.db.outbox.count()).toBe(0);
		expect(await p.db.scores.count()).toBe(0);
	});

	it('a change to an unsent report builds on it', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.reports.save(PATROL, plain(15));
		const [first, edit] = await p.waiting();
		expect(edit).toMatchObject({ baseFrom: first.commandId, baseVersion: null });
		await p.send(accept(7));
		expect(p.sent.map((c) => c.baseVersion)).toEqual([null, 7]);
		expect(await p.score()).toMatchObject({ points: 15, sync: 'synced' });
	});

	it.each([
		['refused', refuse, 3],
		['quarantined', quarantine, 3],
		['in conflict', differ, 5]
	] as const)('a change to a report that is %s builds on the score the server has, and is waiting again', async (_name, answer, version) => {
		const p = await phone();
		await p.fromServer({ mine: true, version: 3 });
		await p.reports.save(PATROL, plain(12));
		await p.send(answer);
		await p.reports.save(PATROL, plain(15));
		expect((await p.waiting())[0]).toMatchObject({ baseFrom: null, baseVersion: version });
		expect(await p.score()).toMatchObject({ points: 15, sync: 'pending' });
	});
});

describe('undo', () => {
	it('an unsent report disappears without a trace', async () => {
		const p = await phone();
		const g = await p.reports.save(PATROL, [...plain(12), { itemId: COUNT, value: 2, style: null }]);
		expect(await p.reports.undo(g)).toBe(false);
		expect(await p.db.outbox.count()).toBe(0);
		expect(await p.db.scores.count()).toBe(0);
	});

	it('an unsent change goes back to the unsent report before it', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		const g = await p.reports.save(PATROL, plain(15));
		expect(await p.reports.undo(g)).toBe(false);
		expect(await p.score()).toMatchObject({ points: 12, sync: 'pending' });
		await p.send(accept());
		expect(p.sent.map((c) => c.payload)).toMatchObject([{ value: 12 }]);
	});

	it.each([
		['my own', true],
		["somebody else's", false]
	])("an unsent change to %s score shows the server's again", async (_name, mine) => {
		const p = await phone();
		await p.fromServer({ mine });
		const g = await p.reports.save(PATROL, plain(15));
		expect(await p.reports.undo(g)).toBe(false);
		expect(await p.score()).toMatchObject({ points: 8, by: 'Anna', sync: 'synced' });
		expect(await p.waiting()).toEqual([]);
	});

	it.each([
		['refused', refuse],
		['quarantined', quarantine],
		['in conflict', differ]
	] as const)('an unsent change to a report that was %s does not bring that one back', async (_name, answer) => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(answer);
		const g = await p.reports.save(PATROL, plain(15));
		await p.reports.undo(g);
		expect(await p.score()).toBeNull();
	});

	it('an earlier unsent report leaves the newer one alone, which is still sent', async () => {
		const p = await phone();
		const g = await p.reports.save(PATROL, plain(12));
		await p.reports.save(PATROL, plain(15));
		await p.reports.undo(g);
		expect(await p.score()).toMatchObject({ points: 15, sync: 'pending' });
		await p.send(accept());
		expect(p.sent.map((c) => c.payload)).toMatchObject([{ value: 15 }]);
	});

	it('an unsent withdrawal: the report is back', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(accept());
		const g = await p.reports.withdraw(PATROL, [PLAIN]);
		expect(await p.reports.undo(g)).toBe(false);
		expect(await p.score()).toMatchObject({ points: 12, state: 'active', sync: 'synced' });
	});

	it('an unsent withdrawal of an unsent report: the report is back, and is sent', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.reports.undo(await p.reports.withdraw(PATROL, [PLAIN]));
		expect(await p.score()).toMatchObject({ points: 12, state: 'active', sync: 'pending' });
		await p.send(accept());
		expect(p.sent.map((c) => c.type)).toEqual(['SetScore']);
	});

	it('a sent report made after an unsent withdrawal is withdrawn: the old score is not sent', async () => {
		const p = await phone();
		await p.fromServer({ mine: true });
		await p.reports.withdraw(PATROL, [PLAIN]);
		const g = await p.reports.save(PATROL, plain(15));
		await p.send(accept(4));
		expect(await p.reports.undo(g)).toBe(true);
		await p.send(accept(5));
		expect(p.sent.map((c) => c.type)).toEqual(['VoidScore', 'SetScore', 'VoidScore']);
	});

	it('a sent first report is withdrawn', async () => {
		const p = await phone();
		const g = await p.reports.save(PATROL, plain(12));
		await p.send(accept(1));
		expect(await p.reports.undo(g)).toBe(true);
		expect(await p.score()).toMatchObject({ state: 'void', sync: 'pending' });
		await p.send(accept(2));
		expect(p.sent[1]).toMatchObject({ type: 'VoidScore', baseVersion: 1, payload: { patrolId: PATROL, itemId: PLAIN } });
	});

	it('a sent change to my own report sends the earlier score again', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [{ itemId: STYLED, value: 12, style: 2 }]);
		await p.send(accept(1));
		const g = await p.reports.save(PATROL, [{ itemId: STYLED, value: 15, style: 3 }]);
		await p.send(accept(2));
		expect(await p.reports.undo(g)).toBe(true);
		expect(await p.score(STYLED)).toMatchObject({ points: 12, stylePoints: 2, sync: 'pending' });
		await p.send(accept(3));
		expect(p.sent[2]).toMatchObject({ type: 'SetScore', baseVersion: 2, payload: { value: 12, style: 2 } });
	});

	it("a sent change to somebody else's score is withdrawn: their score is never sent as mine", async () => {
		const p = await phone();
		await p.fromServer({ mine: false });
		const g = await p.reports.save(PATROL, plain(15));
		await p.send(accept(4));
		expect(await p.reports.undo(g)).toBe(true);
		await p.send(accept(5));
		expect(p.sent.map((c) => c.type)).toEqual(['SetScore', 'VoidScore']);
		expect(p.sent.some((c) => (c.payload as { value?: number }).value === 8)).toBe(false);
	});

	it('a sent report over a score that had been withdrawn is withdrawn, not restored', async () => {
		const p = await phone();
		await p.fromServer({ mine: true, state: 'void' });
		const g = await p.reports.save(PATROL, plain(15));
		await p.send(accept(4));
		await p.reports.undo(g);
		expect((await p.waiting()).map((r) => r.type)).toEqual(['VoidScore']);
	});

	it('a report sent without an answer is not deleted but taken back, after it', async () => {
		const p = await phone();
		const g = await p.reports.save(PATROL, plain(12));
		await p.sendWithoutAnswer();
		expect(await p.reports.undo(g)).toBe(true);
		await p.send(accept(1));
		expect(p.sent.map((c) => [c.type, c.deviceSeq])).toEqual([
			['SetScore', 1],
			['VoidScore', 2]
		]);
	});

	it('signed just as undo begins: the report may be on its way, so it is taken back and not deleted', async () => {
		const p = await phone();
		const g = await p.reports.save(PATROL, plain(12));
		// The sync engine gets in just before undo's transaction.
		const transaction = p.db.transaction.bind(p.db) as (...args: unknown[]) => Promise<unknown>;
		p.db.transaction = (async (...args: unknown[]) => {
			p.db.transaction = transaction as typeof p.db.transaction;
			await p.send(accept(1));
			return transaction(...args);
		}) as unknown as typeof p.db.transaction;
		expect(await p.reports.undo(g)).toBe(true);
		await p.send(accept(2));
		expect(p.sent.map((c) => c.type)).toEqual(['SetScore', 'VoidScore']);
	});

	it('a sent withdrawal, or a group that is gone, has nothing to undo', async () => {
		const p = await phone();
		await p.fromServer({ mine: true });
		const g = await p.reports.withdraw(PATROL, [PLAIN]);
		await p.send(accept(4));
		expect(await p.reports.undo(g)).toBe(false);
		expect(await p.reports.undo(uuidv7())).toBe(false);
		expect(await p.waiting()).toEqual([]);
	});
});

describe('withdraw', () => {
	it('an unsent report: both are sent, the withdrawal after the report', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.reports.withdraw(PATROL, [PLAIN]);
		const view = await p.view();
		expect(view.stationResult(PATROL, [PLAIN])).toBeNull();
		expect(view.stationReport(PATROL, [PLAIN])).toMatchObject({ result: null, voidPending: true, mine: false, sync: 'pending' });
		await p.send(accept(1));
		expect(p.sent.map((c) => c.type)).toEqual(['SetScore', 'VoidScore']);
		expect((await p.view()).stationReport(PATROL, [PLAIN])).toBeNull();
	});

	it("takes back only what this phone reported, not others' scores or items without one", async () => {
		const p = await phone();
		await p.fromServer({ mine: true, version: 3 }, PLAIN);
		await p.fromServer({ mine: false }, STYLED);
		await p.reports.withdraw(PATROL, ITEMS);
		expect(await p.waiting()).toMatchObject([{ type: 'VoidScore', baseVersion: 3, payload: { itemId: PLAIN } }]);
		expect(await p.score(STYLED)).toMatchObject({ points: 8, state: 'active', by: 'Anna' });
	});

	it('twice is the same as once', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.reports.withdraw(PATROL, [PLAIN]);
		await p.reports.withdraw(PATROL, [PLAIN]);
		expect((await p.waiting()).map((r) => r.type)).toEqual(['SetScore', 'VoidScore']);
	});

	it('a report in conflict: built on the score it differs from, and the conflict is no longer shown', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(differ);
		await p.reports.withdraw(PATROL, [PLAIN]);
		expect((await p.waiting())[0]).toMatchObject({ type: 'VoidScore', baseVersion: 5, baseFrom: null });
		expect(await p.view()).toMatchObject({ conflictCount: 0, pendingCount: 1 });
	});
});

describe('withdraw a refused report', () => {
	it('the refusal is no longer shown', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(refuse);
		await p.reports.withdraw(PATROL, [PLAIN]);
		expect(await p.view()).toMatchObject({ rejectedCount: 0, pendingCount: 1 });
		expect((await p.view()).stationReport(PATROL, [PLAIN])).toMatchObject({ problem: null, voidPending: true });
	});
});

describe('dismiss a refused report', () => {
	it('shows what the server has, and sends nothing', async () => {
		const p = await phone();
		await p.fromServer({});
		await p.reports.save(PATROL, plain(12));
		await p.send(refuse);
		await p.reports.dismissRefused(PATROL, ITEMS);
		expect(await p.score()).toMatchObject({ points: 8, by: 'Anna', sync: 'synced' });
		expect(await p.view()).toMatchObject({ rejectedCount: 0, pendingCount: 0 });
	});

	it('a first report leaves nothing behind in the log', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(refuse);
		await p.reports.dismissRefused(PATROL, [PLAIN]);
		expect((await p.view()).stationReport(PATROL, [PLAIN])).toBeNull();
	});

	it('leaves items that are waiting or in conflict, and other stations, alone', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [...plain(12), { itemId: STYLED, value: 10, style: 3 }]);
		await p.send((c) => ((c.payload as { itemId: string }).itemId === PLAIN ? differ(c) : refuse(c)));
		await p.reports.save(PATROL, [{ itemId: COUNT, value: 4, style: null }]);
		await p.reports.dismissRefused(PATROL, [PLAIN, COUNT]);
		expect(await p.score(PLAIN)).toMatchObject({ points: 12, sync: 'conflict' });
		expect(await p.score(COUNT)).toMatchObject({ points: 8, sync: 'pending' });
		expect(await p.score(STYLED)).toMatchObject({ points: 10, sync: 'problem' });
	});
});

describe('patrol status from the desk', () => {
	const override = async (p: Awaited<ReturnType<typeof phone>>) => (await p.view()).statusOverride.get(PATROL)?.status;

	it('is shown at once, and until the server has it', async () => {
		const p = await phone();
		await p.reports.setStatus(PATROL, 'active');
		expect(await override(p)).toBe('active');
		expect(await p.view()).toMatchObject({ pendingCount: 1 });
		await p.send(accept());
		expect(p.sent[0]).toMatchObject({ type: 'SetStatus', payload: { patrolId: PATROL, status: 'active' }, baseVersion: null });
		expect(await override(p)).toBeUndefined();
		expect((await p.db.packs.get(SLUG))!.pack.patrols[0].status).toBe('active');
	});

	it('undo unsent: it is dropped', async () => {
		const p = await phone();
		const g = await p.reports.setStatus(PATROL, 'active');
		expect(await p.reports.undo(g)).toBe(false);
		expect(await override(p)).toBeUndefined();
		expect(await p.waiting()).toEqual([]);
	});

	it("uses the server's time", async () => {
		const p = await phone();
		await p.reports.setStatus(PATROL, 'active');
		const at = p.clock.now + OFFSET_MS;
		expect((await p.view()).statusOverride.get(PATROL)!.at).toBe(at);
		await p.send(accept());
		expect(p.sent[0].clientNow).toBe(new Date(at).toISOString());
	});

	it('undo of an older unsent status leaves the newer one alone', async () => {
		const p = await phone();
		const g = await p.reports.setStatus(PATROL, 'active');
		await p.reports.setStatus(PATROL, 'finished');
		await p.reports.undo(g);
		expect(await override(p)).toBe('finished');
	});

	it('undo sent: the status before it is sent, also when that one was not confirmed yet', async () => {
		const p = await phone();
		await p.reports.setStatus(PATROL, 'active');
		const g = await p.reports.setStatus(PATROL, 'finished');
		await p.send(accept());
		expect(await p.reports.undo(g)).toBe(true);
		await p.send(accept());
		expect(p.sent.map((c) => (c.payload as { status: string }).status)).toEqual(['active', 'finished', 'active']);
	});

	it('undo sent, for a patrol the phone did not know: nothing to go back to', async () => {
		const p = await phone();
		const g = await p.reports.setStatus(uuidv7(), 'active');
		await p.send(accept());
		expect(await p.reports.undo(g)).toBe(false);
	});

	it('refused: counted until it is changed again', async () => {
		const p = await phone();
		await p.reports.setStatus(PATROL, 'active');
		await p.send(refuse);
		expect(await p.view()).toMatchObject({ rejectedCount: 1, pendingCount: 0 });
		await p.reports.setStatus(PATROL, 'finished');
		expect(await p.view()).toMatchObject({ rejectedCount: 0, pendingCount: 1 });
	});
});

const T = (minute: number) => new Date(Date.parse('2026-05-09T10:00:00.000Z') + minute * 60_000).toISOString();
const own = (value: number, at = T(0)) => ({ points: value, stylePoints: 0, raw: { value, style: null }, at });
const listed = (note: string | null = null, mine = 12): PackConflict => ({
	patrolId: PATROL,
	stationId: STATION,
	own: { at: T(0), note, values: [{ itemId: PLAIN, points: mine, stylePoints: 0 }] },
	others: [{ by: 'Erik', at: T(5), values: [{ itemId: PLAIN, points: 7, stylePoints: 0 }] }]
});

/** The first to report: 12 points, sent, and the pack says that Erik differs. */
async function first(note: string | null = null) {
	const p = await phone();
	await p.fromServer({ points: 12, raw: { value: 12, style: null }, mine: true, by: 'Testtelefon', at: T(0), own: own(12) });
	await p.listed(listed(note));
	return p;
}
const conflictOf = async (p: Awaited<ReturnType<typeof phone>>) => (await p.view()).stationReport(PATROL, ITEMS)?.open ?? null;

describe('a conflict in the pack', () => {
	it('is shown to the first one to report too, with both reports and their times', async () => {
		const p = await first();
		const view = await p.view();
		expect(view.conflictCount).toBe(1);
		expect(view.score(PATROL, PLAIN)).toMatchObject({ points: 12, sync: 'conflict' });
		expect(view.stationReport(PATROL, ITEMS)).toMatchObject({ sync: 'conflict', mine: true });
		expect(await conflictOf(p)).toEqual({
			hqOnly: false,
			patrolId: PATROL,
			stationId: STATION,
			own: { at: Date.parse(T(0)), values: [{ itemId: PLAIN, points: 12, stylePoints: 0 }], waiting: false },
			others: [{ by: 'Erik', at: Date.parse(T(5)), values: [{ itemId: PLAIN, points: 7, stylePoints: 0 }] }],
			comment: { text: '', state: 'none' }
		});
	});

	it('counts conflicts, not items, whether from the pack or the server’s answer', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [...plain(12), { itemId: COUNT, value: 2, style: null }]);
		await p.send(differ);
		expect((await p.view()).conflictCount).toBe(1);
		// Not listed yet: only what the server answered can be shown, and no comment is offered.
		const answered = (await conflictOf(p))!;
		expect(answered).toMatchObject({ others: null, comment: null });
		expect(answered.own.values.map((v) => v.points).sort((a, b) => a - b)).toEqual([4, 12]);
		await p.listed(listed());
		expect((await p.view()).conflictCount).toBe(1);
		expect(await conflictOf(p)).toMatchObject({ others: [{ by: 'Erik' }] });
	});

	it('is gone at once when the report is withdrawn, before and after it is sent, and until the next pull', async () => {
		const p = await first('Hej');
		await p.reports.withdraw(PATROL, ITEMS);
		expect((await p.view()).conflicts).toEqual([]);
		await p.send(accept(2));
		expect((await p.view()).conflicts).toEqual([]);
	});

	it('shows an unsent change as my report, with the time it was first made', async () => {
		const p = await first();
		await p.reports.save(PATROL, plain(9));
		expect(await conflictOf(p)).toMatchObject({ own: { at: Date.parse(T(0)), values: [{ points: 9 }], waiting: true } });
		await p.send(accept(2));
		expect(await conflictOf(p)).toMatchObject({ own: { at: Date.parse(T(0)), values: [{ points: 9 }], waiting: false } });
	});

	it('about a patrol HQ has deleted is none, but the unsent report still counts as waiting', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(differ);
		await p.reports.save(PATROL, plain(13));
		await p.db.scores.toCollection().modify({ conflict: { points: 8, stylePoints: 0, version: 1, state: 'active' } });
		expect((await p.view()).conflictCount).toBe(1);
		const row = (await p.db.packs.get(SLUG))!;
		await p.db.packs.put({ ...row, pack: { ...row.pack, patrols: [], conflicts: [] } });
		expect(await p.view()).toMatchObject({ conflictCount: 0, pendingCount: 1 });
	});

	it('shows the score apart only when no report says the same', async () => {
		const p = await first();
		const apart = async () => {
			const view = await p.view();
			return view.scoreApart(view.conflicts[0], ITEMS);
		};
		expect(await apart()).toBeNull(); // mine
		await p.fromServer({ points: 7, by: 'Erik', mine: true, own: own(12) });
		expect(await apart()).toBeNull(); // Erik's
		await p.fromServer({ points: 9, by: 'Tävlingsledningen', mine: true, own: own(12) });
		expect(await apart()).toEqual({ points: 9, stylePoints: 0, by: 'Tävlingsledningen' });
		// HQ gave one more item: nobody's report says all of it.
		await p.fromServer({ points: 12, by: 'Testtelefon', mine: true, own: own(12) });
		await p.fromServer({ points: 4, by: 'Tävlingsledningen' }, COUNT);
		expect(await apart()).toEqual({ points: 16, stylePoints: 0, by: null });
		await p.fromServer({ state: 'void' });
		await p.fromServer({ state: 'void' }, COUNT);
		expect(await apart()).toEqual({ points: null, stylePoints: 0, by: null });
	});

	it('at other stations: counted per station, with one to open', async () => {
		const p = await first();
		const [a, b, second] = [uuidv7(), uuidv7(), uuidv7()];
		await p.listed(listed(), ...[a, b].map((patrolId) => ({ ...listed(), patrolId, stationId: second })));
		const row = (await p.db.packs.get(SLUG))!;
		const item = { ...row.pack.items[0], id: uuidv7(), stationId: second };
		const conflicts = row.pack.conflicts!.map((c) =>
			c.stationId === second ? { ...c, own: { ...c.own, values: [{ itemId: item.id, points: 3, stylePoints: 0 }] } } : c
		);
		await p.db.packs.put({ ...row, pack: { ...row.pack, items: [...row.pack.items, item], conflicts } });
		const view = await p.view();
		expect(view.conflictsElsewhere(STATION)).toEqual([{ stationId: second, patrolId: a, count: 2 }]);
		expect(view.conflictsElsewhere(second)).toEqual([{ stationId: STATION, patrolId: PATROL, count: 1 }]);
	});

	it('that HQ has to settle after the withdrawal of a chosen report is no longer mine', async () => {
		const p = await first();
		await p.reports.withdraw(PATROL, ITEMS);
		await p.send(differ);
		const view = await p.view();
		expect(view.conflictCount).toBe(0);
		expect(view.stationReport(PATROL, ITEMS)).toMatchObject({ open: null, conflict: { points: 8 }, mine: false });
	});
});

describe('a comment', () => {
	const comment = async (p: Awaited<ReturnType<typeof phone>>) => (await conflictOf(p))?.comment;

	it('waits, is sent, and is then shown without another pull; the score is untouched', async () => {
		const p = await first('Gammal');
		const score = await p.db.scores.toArray();
		expect(await comment(p)).toEqual({ text: 'Gammal', state: 'saved' });
		await p.reports.setNote(PATROL, ITEMS, '  Vi bytte nummer ');
		expect(await comment(p)).toEqual({ text: 'Vi bytte nummer', state: 'waiting' });
		await p.send(accept(3));
		expect(p.sent).toMatchObject([{ type: 'SetNote', payload: { patrolId: PATROL, itemId: PLAIN, note: 'Vi bytte nummer' } }]);
		expect(await comment(p)).toEqual({ text: 'Vi bytte nummer', state: 'saved' });
		expect(await p.db.scores.toArray()).toEqual(score);
	});

	it('waiting is not a report waiting, but is counted', async () => {
		const p = await first();
		await p.reports.setNote(PATROL, ITEMS, 'Hej');
		expect(await p.view()).toMatchObject({ pendingCount: 0, pendingNoteCount: 1 });
		await p.reports.save(PATROL, plain(9));
		expect(await p.view()).toMatchObject({ pendingCount: 1, pendingNoteCount: 1 });
		await p.send(accept(2));
		expect(await p.view()).toMatchObject({ pendingCount: 0, pendingNoteCount: 0 });
	});

	it('is cleared with an empty text', async () => {
		const p = await first('Gammal');
		await p.reports.setNote(PATROL, ITEMS, ' ');
		expect(await comment(p)).toEqual({ text: '', state: 'waiting' });
		await p.send((c) => ({ commandId: c.commandId, result: 'duplicate', version: 3 }));
		expect((p.sent[0].payload as { note: unknown }).note).toBeNull();
		expect(await comment(p)).toEqual({ text: '', state: 'none' });
	});

	it.each([
		['refused', refuse],
		['quarantined', quarantine]
	] as const)('%s: the volunteer is told, with the text, until a new one is written', async (_name, answer) => {
		const p = await first('Gammal');
		await p.reports.setNote(PATROL, ITEMS, 'Ny');
		await p.send(answer);
		expect(await comment(p)).toEqual({ text: 'Ny', state: 'refused' });
		await p.reports.setNote(PATROL, ITEMS, 'Nyare');
		expect(await comment(p)).toEqual({ text: 'Nyare', state: 'waiting' });
		await p.send(accept(3));
		await p.db.outbox.filter((r) => r.state === 'accepted').delete(); // pruned after two hours
		expect(await comment(p)).toEqual({ text: 'Nyare', state: 'saved' });
	});

	it('goes after the report and before a later change, also when the clock steps back', async () => {
		const p = await phone();
		await p.reports.save(PATROL, [...plain(12), { itemId: COUNT, value: 2, style: null }]);
		p.clock.now -= 3600_000;
		await p.reports.setNote(PATROL, ITEMS, 'Första');
		p.clock.now -= 3600_000;
		await p.reports.setNote(PATROL, ITEMS, 'Andra');
		p.clock.now -= 3600_000;
		await p.reports.save(PATROL, [
			{ ...plain(13)[0], note: 'Tredje' },
			{ itemId: COUNT, value: 3, style: null }
		]);
		await p.send(accept(1));
		expect(p.sent.map((c) => (c.payload as { note?: string }).note ?? c.type)).toEqual(['SetScore', 'SetScore', 'Första', 'Andra', 'Tredje', 'SetScore']);
	});

	it('of a withdrawn report does not show on the next one, sent or not', async () => {
		const p = await first('Gammal');
		await p.reports.setNote(PATROL, ITEMS, 'Om den förra');
		await p.reports.withdraw(PATROL, ITEMS);
		await p.reports.save(PATROL, plain(9));
		expect(await comment(p)).toEqual({ text: '', state: 'none' });
		await p.reports.setNote(PATROL, ITEMS, 'Om den nya');
		expect(await comment(p)).toEqual({ text: 'Om den nya', state: 'waiting' });
	});

	it('needs an own report: without one, or after a withdrawal or a refusal, nothing is stored', async () => {
		const p = await phone();
		await p.fromServer({ mine: false });
		await expect(p.reports.setNote(PATROL, ITEMS, 'Hej')).rejects.toThrow(/ingen egen rapport/);
		await p.fromServer({ mine: true, own: own(8) });
		await p.reports.withdraw(PATROL, ITEMS);
		await expect(p.reports.setNote(PATROL, ITEMS, 'Hej')).rejects.toThrow(/ingen egen rapport/);
		const q = await phone();
		await q.reports.save(PATROL, plain(12));
		await q.send(refuse);
		await expect(q.reports.setNote(PATROL, ITEMS, 'Hej')).rejects.toThrow(/ingen egen rapport/);
		expect((await p.db.outbox.toArray()).concat(await q.db.outbox.toArray()).some((r) => r.type === 'SetNote')).toBe(false);
	});
});

describe('reporting a patrol that is already reported', () => {
	it('by me: my own score and time, also when somebody else’s is the score', async () => {
		const p = await phone();
		await p.fromServer({ points: 7, by: 'Erik', at: T(5), mine: true, own: own(12, T(0)) });
		const view = await p.view();
		expect(view.earlier(PATROL, ITEMS)).toEqual({ by: 'me', name: 'Testtelefon', points: 12, stylePoints: 0, at: Date.parse(T(0)) });
		expect(view.own(PATROL, PLAIN)).toMatchObject({ points: 12, raw: { value: 12 } });
		expect(view.score(PATROL, PLAIN)).toMatchObject({ points: 7, by: 'Erik' });
	});

	it('by somebody else, or by nobody', async () => {
		const p = await phone();
		expect((await p.view()).earlier(PATROL, ITEMS)).toBeNull();
		await p.fromServer({ at: T(5) });
		const view = await p.view();
		expect(view.earlier(PATROL, ITEMS)).toEqual({ by: 'other', name: 'Anna', points: 8, stylePoints: 0, at: Date.parse(T(5)) });
		expect(view.own(PATROL, PLAIN)).toBeNull();
	});

	it('"Den förra var fel patrull" offline, with the earlier one not sent: a new, empty start, and a report of its own', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		const before = (await p.score())!.at;
		p.clock.now += 600_000;
		await p.reports.withdraw(PATROL, ITEMS);
		expect((await p.view()).earlier(PATROL, ITEMS)).toBeNull();
		expect((await p.view()).own(PATROL, PLAIN)).toBeNull();
		await p.reports.save(PATROL, plain(9));
		expect((await p.score())!.at).toBeGreaterThan(before + 600_000);
		await p.send(accept(1));
		expect(p.sent.map((c) => [c.type, (c.payload as { value?: number }).value])).toEqual([
			['SetScore', 12],
			['VoidScore', undefined],
			['SetScore', 9]
		]);
	});

	it('after withdrawing a sent report, the server’s old copy of it is nobody else’s; somebody else’s score still is', async () => {
		const p = await phone();
		await p.fromServer({ by: 'Testtelefon', mine: true, own: own(8) });
		await p.reports.withdraw(PATROL, ITEMS);
		expect((await p.view()).earlier(PATROL, ITEMS)).toBeNull();
		const q = await phone();
		await q.fromServer({ by: 'Anna', points: 7, mine: true, own: own(8) });
		await q.reports.withdraw(PATROL, ITEMS);
		expect((await q.view()).earlier(PATROL, ITEMS)).toMatchObject({ by: 'other', name: 'Anna', points: 7 });
	});

	it('whose score it is does not depend on the name: two volunteers called the same', async () => {
		const p = await phone();
		await p.fromServer({ by: 'Testtelefon', points: 7, mine: true, own: own(7), fromMe: false });
		await p.reports.withdraw(PATROL, ITEMS);
		expect((await p.view()).earlier(PATROL, ITEMS)).toMatchObject({ by: 'other', points: 7 });
		const q = await phone();
		await q.fromServer({ by: 'Mitt förra namn', mine: true, own: own(8), fromMe: true });
		await q.reports.withdraw(PATROL, ITEMS);
		expect((await q.view()).earlier(PATROL, ITEMS)).toBeNull();
	});

	it('a change keeps the time of the report, and undoing it sends my own score, not the one that counts', async () => {
		const p = await phone();
		await p.fromServer({ points: 7, by: 'Erik', at: T(5), mine: true, own: own(12, T(0)) });
		const g = await p.reports.save(PATROL, plain(13));
		expect((await p.score())!.at).toBe(Date.parse(T(0)));
		await p.send(accept(4));
		expect((await p.db.scores.toArray())[0].server).toMatchObject({ at: T(0), own: { points: 13, at: T(0) } });
		await p.reports.undo(g);
		expect((await p.waiting())[0].payload).toMatchObject({ value: 12 });
	});

	it('a report that was refused was never made: the next one is made now', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(refuse);
		p.clock.now += 600_000;
		await p.reports.save(PATROL, plain(12));
		expect((await p.score())!.at).toBe(p.clock.now + OFFSET_MS);
	});
});

describe('when the phone has lost its access, and the pack is gone', () => {
	it('nothing is saved, withdrawn or commented without saying so', async () => {
		const p = await phone();
		await p.fromServer({ mine: true, own: own(8) });
		await p.db.packs.clear();
		await expect(p.reports.save(PATROL, plain(12))).rejects.toThrow(/finns inte kvar/);
		await expect(p.reports.withdraw(PATROL, ITEMS)).rejects.toThrow(/finns inte kvar/);
		await expect(p.reports.setNote(PATROL, ITEMS, 'Hej')).rejects.toThrow(/finns inte kvar/);
		expect(await p.db.outbox.count()).toBe(0);
		expect(await p.score()).toMatchObject({ points: 8, sync: 'synced' });
	});
});

describe('what an older app or server has left out', () => {
	it('a pack without conflicts: the server’s answer is shown as before, and no comment is offered', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(differ);
		expect((await p.view()).stationReport(PATROL, ITEMS)).toMatchObject({ sync: 'conflict', conflict: { points: 8 }, open: { others: null, comment: null } });
	});

	it('a stored score without `own`: it is my report when it is marked as mine', async () => {
		const p = await phone();
		await p.fromServer({ mine: true, by: 'Testtelefon', at: T(3) });
		expect((await p.view()).earlier(PATROL, ITEMS)).toMatchObject({ by: 'me', points: 8, at: Date.parse(T(3)) });
	});

	it('rows without pack items: a conflict is still one, about its patrol', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.send(differ);
		const view = new ReportView({
			slug: SLUG,
			displayName: 'Testtelefon',
			scores: await p.db.scores.toArray(),
			outbox: await p.db.outbox.toArray(),
			statuses: []
		});
		expect(view.conflicts).toMatchObject([{ patrolId: PATROL, stationId: null }]);
		expect(view.stationReport(PATROL, ITEMS)!.open).not.toBeNull();
	});
});

describe('a patrol that is removed while the phone has no coverage', () => {
	const removed: Answer = (c) => ({ commandId: c.commandId, result: 'accepted', version: 2, patrolRemoved: true });
	const packWith = async (p: Awaited<ReturnType<typeof phone>>, present: boolean, scores: object[] = []) => {
		const { pack } = (await p.db.packs.get(SLUG))!;
		return { ...pack, unchanged: false, serverTime: new Date().toISOString(), patrols: present ? [{ id: PATROL, number: 12, name: 'Vargarna' }] : [], scores };
	};
	/** A whole round: the phone sends what waits, and then fetches the pack, with or without the patrol. */
	async function round(p: Awaited<ReturnType<typeof phone>>, answer: Answer, pack: object) {
		const fetch = (async (url: string, init?: RequestInit) => {
			if (!String(url).endsWith('/sync/commands')) return Response.json(pack);
			const bodies = (JSON.parse(String(init!.body)) as { commands: string[] }).commands.map((j) => peekJws<CommandBody>(j));
			return Response.json({ results: bodies.map(answer) });
		}) as typeof globalThis.fetch;
		await new SyncEngine(p.db, SLUG, fetch).run();
	}
	const unchanged = () => ({ unchanged: true, cursor: 1, serverTime: new Date().toISOString() });

	it('the volunteer is told which one, until it is dismissed: also after the patrol has left the pack, and hours later', async () => {
		const p = await phone();
		p.clock.now = Date.now() - 5 * 3600_000;
		await p.reports.save(PATROL, plain(12));
		await p.send(removed);
		const told = { patrols: [{ id: PATROL, number: 12 }], reports: 1 };
		expect((await p.view()).removedNotice).toEqual(told);
		await round(p, removed, await packWith(p, false));
		expect((await p.view()).removedNotice).toEqual(told);
		expect(await p.db.scores.count()).toBe(0);
		expect(JSON.stringify([await p.db.outbox.toArray(), await p.db.scores.toArray()])).not.toContain('Vargarna');
		await p.reports.dismissRemoved([PATROL]);
		expect((await p.view()).removedNotice).toBeNull();
		await round(p, removed, unchanged());
		expect(await p.db.outbox.count()).toBe(0);
	});

	it('the notice goes when the patrol is back, whether or not the phone has the new pack already, and does not return', async () => {
		for (const pack of ['fetched', 'already there']) {
			const p = await phone();
			await p.reports.save(PATROL, plain(12));
			await p.send(removed);
			expect((await p.view()).removedNotice).not.toBeNull();
			await round(p, removed, pack === 'fetched' ? await packWith(p, true) : unchanged());
			expect((await p.view()).removedNotice).toBeNull();
			await round(p, removed, await packWith(p, false));
			expect((await p.view()).removedNotice).toBeNull();
		}
	});

	it('a conflict and a second answer say it too; an older server says nothing, and nothing is told', async () => {
		for (const [answer, told] of [
			[(c: CommandBody) => ({ ...differ(c), patrolRemoved: true }) as CommandResult, true],
			[(c: CommandBody) => ({ commandId: c.commandId, result: 'duplicate', patrolRemoved: true }) as CommandResult, true],
			[differ, false],
			[accept(2), false]
		] as const) {
			const p = await phone();
			await p.reports.save(PATROL, plain(12));
			await round(p, answer, await packWith(p, false));
			const view = await p.view();
			expect(view.removedNotice !== null).toBe(told);
			expect(view).toMatchObject({ conflictCount: 0, rejectedCount: 0, pendingCount: 0, gone: [] });
		}
	});

	it('what is unsent, refused or in quarantine is listed with its number and points, and is as before when the patrol is back', async () => {
		for (const [answer, expected, sync] of [
			[null, { waiting: true, review: false, problem: null }, 'pending'],
			[refuse, { waiting: false, review: false, problem: 'Tävlingen är avslutad' }, 'problem'],
			[quarantine, { waiting: false, review: true, problem: null }, 'review']
		] as const) {
			const p = await phone();
			await p.reports.save(PATROL, plain(12));
			if (answer) await p.send(answer);
			const before = (await p.view()).score(PATROL, PLAIN);
			expect((await p.view()).gone).toEqual([]);
			// Fetched by a lead's decision, say: that does not send everything first.
			const pull = async (pack: object) => new SyncEngine(p.db, SLUG, (async () => Response.json(pack)) as typeof globalThis.fetch).pull();
			await pull(await packWith(p, false));
			expect((await p.view()).gone).toEqual([{ patrolId: PATROL, number: 12, points: 12, stylePoints: 0, status: null, ...expected }]);
			await pull(await packWith(p, true));
			expect((await p.view()).gone).toEqual([]);
			expect((await p.view()).score(PATROL, PLAIN)).toEqual(before);
			expect(before!.sync).toBe(sync);
		}
	});

	it('a refused report can be taken out of the log, at whichever station it was made', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await round(p, refuse, await packWith(p, false));
		expect((await p.view()).rejectedCount).toBe(1);
		await p.reports.dismissGone(PATROL);
		expect(await p.view()).toMatchObject({ rejectedCount: 0, gone: [] });
	});

	it('the desk: a status that is saved is told, and one that is refused is listed until it is dismissed', async () => {
		const p = await phone();
		await p.reports.setStatus(PATROL, 'finished');
		await round(p, removed, await packWith(p, false));
		expect((await p.view()).removedNotice).toMatchObject({ patrols: [{ number: 12 }] });
		const q = await phone();
		await q.reports.setStatus(PATROL, 'finished');
		await round(q, refuse, await packWith(q, false));
		expect((await q.view()).gone).toMatchObject([{ number: 12, points: null, status: 'finished', problem: 'Tävlingen är avslutad' }]);
		await q.reports.dismissGone(PATROL);
		expect(await q.view()).toMatchObject({ rejectedCount: 0, gone: [] });
	});

	it('that goes while the score is being entered can still be reported, with its number', async () => {
		const p = await phone();
		const row = (await p.db.packs.get(SLUG))!;
		await p.db.packs.put({ ...row, pack: { ...row.pack, patrols: [] } });
		await p.reports.save(PATROL, plain(12), 12);
		expect((await p.view()).gone).toMatchObject([{ number: 12, waiting: true }]);
		await round(p, removed, await packWith(p, false));
		expect((await p.view()).removedNotice).toMatchObject({ patrols: [{ number: 12 }] });
	});

	it('reported by an app that did not store the number is told without it', async () => {
		const p = await phone();
		await p.reports.save(PATROL, plain(12));
		await p.db.outbox.toCollection().modify((r) => void delete r.patrolNumber);
		await round(p, removed, await packWith(p, false));
		expect((await p.view()).removedNotice).toMatchObject({ patrols: [{ id: PATROL, number: null }] });
	});
});

describe('unsent reports stored before the app was updated', () => {
	/** Written out in full: this is what is on the phones. It must keep working if the code changes. */
	async function stored(p: Awaited<ReturnType<typeof phone>>) {
		const commandId = uuidv7();
		const groupId = uuidv7();
		const row: OutboxRow = {
			commandId,
			slug: SLUG,
			groupId,
			createdAt: 1_790_000_000_000,
			type: 'SetScore',
			state: 'pending',
			payload: { patrolId: PATROL, itemId: PLAIN, value: 12, style: null },
			baseVersion: null,
			baseFrom: null,
			prevLocal: null
		};
		await p.db.outbox.add(row);
		await p.db.scores.put({
			key: `${SLUG}|${PATROL}|${PLAIN}`,
			slug: SLUG,
			patrolId: PATROL,
			itemId: PLAIN,
			server: null,
			local: { value: 12, style: null, points: 12, stylePoints: 0, state: 'active', at: 1_790_000_000_000, commandId },
			conflict: null,
			problem: null
		});
		return groupId;
	}

	it('are shown as waiting, and sent', async () => {
		const p = await phone();
		await stored(p);
		expect(await p.score()).toMatchObject({ points: 12, sync: 'pending' });
		await p.send(accept());
		expect(p.sent[0].payload).toEqual({ patrolId: PATROL, itemId: PLAIN, value: 12, style: null });
		expect(await p.score()).toMatchObject({ points: 12, sync: 'synced' });
	});

	it('can be undone', async () => {
		const p = await phone();
		await p.reports.undo(await stored(p));
		expect(await p.score()).toBeNull();
		expect(await p.waiting()).toEqual([]);
	});

	it('are stored in the same shape by this version, with the patrol number added', async () => {
		const p = await phone();
		const old = await phone();
		await stored(old);
		await p.reports.save(PATROL, plain(12));
		const shape = async (x: typeof p) => [await x.db.outbox.toArray(), await x.db.scores.toArray()].map(([r]) => Object.keys(r).sort());
		const [row, score] = await shape(old);
		expect(await shape(p)).toEqual([[...row, 'patrolNumber'].sort(), score]);
	});
});
