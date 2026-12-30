/**
 * The volunteer's own reports on the phone, through PhoneReports and ReportView, against an in-memory
 * IndexedDB (fake-indexeddb). Where a report has been sent, the real sync engine sends it to a stub
 * server. All data is invented.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FieldDB, scoreKey, type OutboxRow, type ServerScore } from './db.ts';
import { generateDeviceKey, peekJws, uuidv7, type CommandBody, type CommandResult, type Snapshot } from './protocol.ts';
import { PhoneReports, ReportView, type ReportSync } from './reports.ts';
import { SyncEngine } from './sync.ts';

const SLUG = 'testtavlingen';
const PATROL = uuidv7();
/** 0–20 points without style, 0–20 with style 0–5, and a count worth 2 points each. */
const PLAIN = uuidv7();
const STYLED = uuidv7();
const COUNT = uuidv7();
const ITEMS = [PLAIN, STYLED, COUNT];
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
	const item = { mode: 'RANGE', min: 0, max: 20, styleEnabled: false, styleMin: 0, styleMax: 5, countsForTiebreak: true };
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
			const [scores, outbox, statuses] = await Promise.all([db.scores.toArray(), db.outbox.toArray(), db.statuses.toArray()]);
			return new ReportView({ slug: SLUG, displayName: 'Testtelefon', scores, outbox, statuses });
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

	it('are stored in the same shape by this version', async () => {
		const p = await phone();
		const old = await phone();
		await stored(old);
		await p.reports.save(PATROL, plain(12));
		const shape = async (x: typeof p) => [await x.db.outbox.toArray(), await x.db.scores.toArray()].map(([r]) => Object.keys(r).sort());
		expect(await shape(p)).toEqual(await shape(old));
	});
});
