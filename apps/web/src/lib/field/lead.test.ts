/**
 * The station lead's part of the phone, against an in-memory IndexedDB (fake-indexeddb) and a stub
 * server: requests that get an answer or none, what leaves the phone with the role, and the rules for
 * what the screens offer. All data is invented.
 */
import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { FieldDB, PACK_FORMAT, scoreKey, type Pack, type ServerScore } from './db.ts';
import { HeldPack } from './heldPack.ts';
import { bannerFor, bannerNow, correction, leadConflicts, LeadDesk, refusalText, whoDecides, type LeadDeed } from './lead.ts';
import {
	generateDeviceKey,
	peekJws,
	uuidv7,
	type CommandBody,
	type LeadAnswer,
	type LeadConflict,
	type LeadRequest,
	type PackConflict,
	type Snapshot
} from './protocol.ts';
import { PhoneReports, ReportView, type OpenConflict } from './reports.ts';
import { AuthError, SyncEngine } from './sync.ts';
import { verifyLeadJws } from './verify.ts';

const SLUG = 'testtavlingen';
const COMP = uuidv7();
const PATROL = uuidv7();
const OTHER_PATROL = uuidv7();
const ITEM = uuidv7();
const STATION = uuidv7();
const CONFLICT = uuidv7();
const REPORTER = uuidv7();

const leadConflict = (over: Partial<LeadConflict> = {}): LeadConflict => ({
	id: CONFLICT,
	patrolId: PATROL,
	stationId: STATION,
	at: '2026-05-09T10:20:00.000Z',
	hqOnly: false,
	decidedBefore: false,
	seen: 'seen-1',
	items: [{ itemId: ITEM, open: true, score: { points: 8, stylePoints: 0 }, apart: false }],
	reports: [
		{
			deviceId: REPORTER,
			by: 'Anna',
			at: '2026-05-09T10:10:00.000Z',
			withdrawn: false,
			values: [{ points: 8, stylePoints: 0 }],
			note: 'Hemlig kommentar',
			counts: [true],
			countsNow: true,
			missing: [],
			partlyAgrees: false,
			mine: false
		}
	],
	...over
});
const score = (over: Partial<Snapshot['scores'][number]> = {}): Snapshot['scores'][number] => ({
	patrolId: PATROL,
	itemId: ITEM,
	points: 8,
	stylePoints: 0,
	raw: { value: 8, style: null },
	state: 'active',
	version: 3,
	at: '2026-05-09T10:20:00.000Z',
	by: 'Anna',
	mine: false,
	contested: false,
	othersReported: true,
	...over
});
const packWith = (over: Partial<Snapshot> = {}) =>
	({
		unchanged: false,
		cursor: 7,
		serverTime: new Date().toISOString(),
		competition: { id: COMP },
		items: [{ id: ITEM, stationId: STATION, name: 'Knopar', mode: 'RANGE', min: 0, max: 20, styleEnabled: false }],
		patrols: [
			{ id: PATROL, number: 12, name: 'Vargarna' },
			{ id: OTHER_PATROL, number: 13, name: 'Björnarna' }
		],
		scores: [score()],
		conflicts: [],
		...over
	}) as unknown as Snapshot;
const LEAD_PACK = packWith({ lead: { conflicts: [leadConflict()] } });
const PLAIN_PACK = packWith({ scores: [score({ othersReported: undefined })] });

const done: LeadAnswer = { ok: true, message: 'Rapporten används.' };
const lost = () => {
	throw new TypeError('Failed to fetch');
};
type Reply = () => Response | Promise<Response>;

/** A lead's phone. `reply` answers …/lead; the snapshot is `now.pack`, and reports are accepted. */
async function phone({ online = true, timeoutMs = 1000, busyMs = 10 } = {}) {
	const db = new FieldDB(`test-${uuidv7()}`);
	const key = await generateDeviceKey();
	const deviceId = uuidv7();
	await db.grants.put({
		slug: SLUG,
		grant: 'grant-1',
		deviceId,
		privateKey: key.privateKey,
		publicJwk: key.publicJwk,
		displayName: 'Lea',
		role: 'station_volunteer',
		stations: [STATION],
		exp: Math.floor(Date.now() / 1000) + 3600,
		nextSeq: 1,
		lastHash: null,
		joinedAt: Date.now(),
		stationId: STATION
	});
	const now = { pack: LEAD_PACK as Pack, reply: (() => Response.json(done)) as Reply, network: true, busySync: false };
	const calls: string[] = [];
	const requests: { body: LeadRequest; jws: string }[] = [];
	const fetch = (async (url: string, init?: RequestInit) => {
		const path = String(url).split(SLUG)[1];
		calls.push(path.split('?')[0]);
		if (!now.network) lost();
		if (path === '/lead') {
			const { request } = JSON.parse(String(init!.body)) as { request: string };
			requests.push({ body: peekJws<LeadRequest>(request), jws: request });
			return Promise.race([
				now.reply(),
				new Promise<never>((_, no) => {
					// As the real fetch: also when time ran out before the request.
					const stop = () => no(new DOMException('Aborted', 'AbortError'));
					if (init!.signal!.aborted) stop();
					else init!.signal!.addEventListener('abort', stop);
				})
			]);
		}
		if (path === '/sync/commands') {
			if (now.busySync) return new Response('Service Unavailable', { status: 503 });
			const bodies = (JSON.parse(String(init!.body)) as { commands: string[] }).commands.map((j) => peekJws<CommandBody>(j));
			return Response.json({ results: bodies.map((c) => ({ commandId: c.commandId, result: 'accepted', version: 1 })) });
		}
		return Response.json({ ...now.pack, serverTime: new Date().toISOString() });
	}) as typeof globalThis.fetch;
	const engine = new SyncEngine(db, SLUG, fetch);
	await engine.pull();
	calls.length = 0;
	return {
		db,
		key,
		deviceId,
		now,
		calls,
		requests,
		engine,
		reports: new PhoneReports(db, SLUG),
		desk: new LeadDesk(db, SLUG, engine, () => online, timeoutMs, busyMs),
		pack: async () => (await db.packs.get(SLUG))?.pack,
		server: async () => (await db.scores.get(scoreKey(SLUG, PATROL, ITEM)))?.server
	};
}

const decide = (over: Partial<Extract<LeadDeed, { type: 'Decide' }>> = {}): LeadDeed => ({
	type: 'Decide',
	conflictId: CONFLICT,
	seen: 'seen-1',
	choice: { use: 'report', deviceId: REPORTER },
	...over
});

describe('a decision', () => {
	it('is signed with the phone’s key, sent at once, and the conflict is gone when it is done', async () => {
		const p = await phone();
		p.now.pack = packWith({ lead: { conflicts: [] } });
		expect(await p.desk.send(decide())).toEqual({ state: 'done', message: 'Rapporten används.', fresh: true });
		const body = await verifyLeadJws(p.requests[0].jws, p.key.publicJwk, p.deviceId);
		expect(body).toMatchObject({ type: 'Decide', competitionId: COMP, conflictId: CONFLICT, seen: 'seen-1', choice: { use: 'report', deviceId: REPORTER } });
		expect(p.calls).toEqual(['/lead', '/snapshot']);
		expect((await p.pack())!.lead!.conflicts).toEqual([]);
	});

	it('is done, but then the network goes: the conflict is not shown as open meanwhile', async () => {
		const p = await phone();
		p.now.reply = () => {
			p.now.network = false;
			return Response.json(done);
		};
		expect(await p.desk.send(decide())).toMatchObject({ state: 'done', fresh: false });
		expect((await p.pack())!.lead!.conflicts).toEqual([]);
	});

	it('without an answer: the same choice again is the same request, another choice or newer reports a new one', async () => {
		const p = await phone();
		p.now.reply = lost;
		const again = async (deed: LeadDeed) => {
			expect(await p.desk.send(deed)).toEqual({ state: 'unreached', sent: true, fresh: false });
			return p.requests.at(-1)!;
		};
		const first = await again(decide());
		expect((await again(decide())).jws).toBe(first.jws);
		const other = await again(decide({ choice: { use: 'report', deviceId: REPORTER, rest: 'keep' } }));
		expect(other.body.requestId).not.toBe(first.body.requestId);
		const newer = await again(decide({ seen: 'seen-2' }));
		expect(newer.body.requestId).not.toBe(other.body.requestId);
		const score = (baseVersion: number, seen: string | null = null): LeadDeed => ({
			type: 'Correct',
			patrolId: PATROL,
			itemId: ITEM,
			baseVersion,
			seen,
			value: 5,
			style: null
		});
		const corrected = await again(score(3));
		expect((await again(score(3))).jws).toBe(corrected.jws);
		expect((await again(score(4, 'seen-2'))).body.requestId).not.toBe(corrected.body.requestId);
		expect((await again(score(4))).body).toMatchObject({ baseVersion: 4, seen: null });

		p.now.reply = () => Response.json(done);
		expect(await p.desk.send(score(4))).toMatchObject({ state: 'done' });
		// Answered: the next one is a new decision, even if it says the same.
		const last = p.requests.at(-1)!.body.requestId;
		await p.desk.send(score(4));
		expect(p.requests.at(-1)!.body.requestId).not.toBe(last);
	});

	it.each<[string, Reply]>([
		['500', () => Response.json({ message: 'Internal Error' }, { status: 500 })],
		['a log-in page on the network', () => new Response('<html>Logga in</html>')],
		['silence', () => new Promise<Response>(() => {})]
	])('%s is no answer: nothing is fetched, queued or changed', async (_, reply) => {
		const p = await phone({ timeoutMs: 50 });
		p.now.reply = reply;
		expect(await p.desk.send(decide())).toEqual({ state: 'unreached', sent: true, fresh: false });
		expect(p.calls).toEqual(['/lead']);
		expect(await p.db.outbox.count()).toBe(0);
		expect((await p.pack())!.lead!.conflicts).toHaveLength(1);
		// Not sent by itself either.
		await p.engine.run();
		expect(p.calls.filter((c) => c === '/lead')).toHaveLength(1);
	});

	it('a busy server: the same request goes once more by itself, and then it is said that the server is busy', async () => {
		const p = await phone();
		const busy = () => new Response('Service Unavailable', { status: 503 });
		p.now.reply = () => (p.requests.length === 1 ? busy() : Response.json(done));
		expect(await p.desk.send(decide())).toMatchObject({ state: 'done' });
		expect(p.requests[1].jws).toBe(p.requests[0].jws);
		expect(p.calls).toEqual(['/lead', '/lead', '/snapshot']);

		p.now.reply = busy;
		const r = await p.desk.send(decide());
		expect(r).toEqual({ state: 'unreached', sent: true, busy: true, fresh: false });
		expect(p.requests).toHaveLength(4);
		const text = refusalText(r as Exclude<typeof r, { state: 'done' }>, 'beslutet');
		expect(text).toContain('Servern har mycket att göra');
		expect(text).not.toContain('kontakt');
		// Pressed again: still the same one.
		await p.desk.send(decide());
		expect(p.requests[4].jws).toBe(p.requests[2].jws);

		// Also when it is the phone's own report, which goes first, that the server has no time for.
		await p.reports.save(PATROL, [{ itemId: ITEM, value: 4, style: null }]);
		p.now.busySync = true;
		expect(await p.desk.send(decide())).toEqual({ state: 'unreached', sent: false, busy: true, fresh: false });
	});

	it('a busy server, and the time runs out while waiting to try again', async () => {
		const p = await phone({ timeoutMs: 50, busyMs: 60_000 });
		p.now.reply = () => new Response('Service Unavailable', { status: 503 });
		expect(await p.desk.send(decide())).toEqual({ state: 'unreached', sent: true, busy: true, fresh: false });
		expect(p.calls).toEqual(['/lead']);
	});

	it('offline: said to be unsent, and it is tried although the browser says there is no network', async () => {
		const p = await phone({ online: false });
		p.now.reply = lost;
		const r = await p.desk.send(decide());
		expect(r).toEqual({ state: 'unreached', sent: false, fresh: false });
		expect(refusalText(r as Exclude<typeof r, { state: 'done' }>, 'beslutet')).toContain('Inget har ändrats');
		p.now.reply = () => Response.json(done);
		expect(await p.desk.send(decide())).toMatchObject({ state: 'done' });
		expect(await p.db.outbox.count()).toBe(0);
	});

	it('refused: says why, and shows the reports as they are now', async () => {
		const p = await phone();
		p.now.pack = packWith({ lead: { conflicts: [leadConflict({ seen: 'seen-2' })] } });
		p.now.reply = () => Response.json({ ok: false, code: 'changed', message: 'Konflikten har ändrats.' }, { status: 409 });
		const r = await p.desk.send(decide());
		expect(r).toEqual({ state: 'refused', code: 'changed', message: 'Konflikten har ändrats.', fresh: true });
		expect((await p.pack())!.lead!.conflicts[0].seen).toBe('seen-2');
	});

	it('to an older server: said, and nothing else happens; a suspended competition gives the server’s words', async () => {
		const p = await phone();
		p.now.reply = () => Response.json({ message: 'Not Found' }, { status: 404 });
		expect(await p.desk.send(decide())).toEqual({ state: 'unsupported', fresh: false });
		p.now.reply = () => Response.json({ message: 'Tävlingen är tillfälligt avstängd' }, { status: 423 });
		expect(await p.desk.send(decide())).toMatchObject({ state: 'refused', message: 'Tävlingen är tillfälligt avstängd' });
	});

	it('with a grant that no longer works: an AuthError, as when syncing', async () => {
		const p = await phone();
		p.now.reply = () => Response.json({ message: 'grant_revoked: Telefonen är frånkopplad' }, { status: 401 });
		await expect(p.desk.send(decide())).rejects.toBeInstanceOf(AuthError);
	});

	it('this phone’s own unsent report on the patrol goes first; one on another patrol does not hold it up', async () => {
		const p = await phone();
		await p.reports.save(OTHER_PATROL, [{ itemId: ITEM, value: 4, style: null }]);
		await p.desk.send(decide());
		expect(p.calls).toEqual(['/lead', '/snapshot']);
		p.calls.length = 0;
		await p.reports.save(PATROL, [{ itemId: ITEM, value: 4, style: null }]);
		await p.desk.send({ type: 'Remove', patrolId: PATROL, itemId: ITEM, baseVersion: 3, seen: null });
		expect(p.calls.slice(0, 2)).toEqual(['/sync/commands', '/lead']);

		await p.reports.save(PATROL, [{ itemId: ITEM, value: 5, style: null }]);
		p.now.network = false;
		p.calls.length = 0;
		expect(await p.desk.send({ type: 'Remove', patrolId: PATROL, itemId: ITEM, baseVersion: 3, seen: null })).toEqual({
			state: 'unreached',
			sent: false,
			fresh: false
		});
		expect(p.calls).toEqual(['/sync/commands']);
		expect(await p.db.outbox.filter((o) => o.state === 'pending' && o.payload.patrolId === PATROL).count()).toBe(1);
	});
});

describe('the role', () => {
	it('removed: others’ conflicts and comments leave the phone at the next sync, also what an open page holds', async () => {
		const p = await phone();
		let shown: Pack | null = null;
		const held = new HeldPack((pack) => (shown = pack));
		const release = held.hold((await p.pack())!);
		expect(leadConflicts(shown)).toHaveLength(1);
		p.now.pack = PLAIN_PACK;
		await p.engine.pull();
		held.stored((await p.pack())!);
		expect(leadConflicts(shown)).toBeNull();
		for (const stored of [shown, await p.db.packs.toArray(), await p.db.scores.toArray()]) {
			expect(JSON.stringify(stored)).not.toContain('Hemlig kommentar');
			expect(JSON.stringify(stored)).not.toContain('othersReported');
		}
		release();
		await Promise.resolve();
		expect(shown).toBeNull();
	});

	it('the access is lost: what is held for the page goes on without the lead’s part', async () => {
		let shown: Pack | null = null;
		const held = new HeldPack((pack) => (shown = pack));
		held.stored(LEAD_PACK);
		expect(shown).toBeNull(); // nobody holds it
		held.hold(LEAD_PACK);
		held.stored(null);
		expect(shown!.patrols).toHaveLength(2);
		expect(leadConflicts(shown)).toBeNull();
		expect(JSON.stringify(shown)).not.toMatch(/Hemlig|othersReported/);
	});

	it('the server says that this phone is no lead: gone at once, also without contact after that, and then fetched in full', async () => {
		const p = await phone();
		p.now.reply = () => {
			p.now.network = false;
			return Response.json({ ok: false, code: 'not_lead', message: 'Du är inte kontrollansvarig.' }, { status: 403 });
		};
		expect(await p.desk.send(decide())).toMatchObject({ state: 'refused', code: 'not_lead', fresh: false });
		expect((await p.pack())!.lead).toBeUndefined();
		expect(await p.server()).not.toHaveProperty('othersReported');
		expect((await p.db.packs.get(SLUG))!.format).toBeUndefined();
	});

	it('given: shows with the next pack, without joining again, and unsent reports stay', async () => {
		const p = await phone();
		p.now.pack = PLAIN_PACK;
		await p.engine.pull();
		expect(leadConflicts(await p.pack())).toBeNull();
		await p.reports.save(PATROL, [{ itemId: ITEM, value: 4, style: null }]);
		const grant = await p.db.grants.get(SLUG);
		p.now.pack = LEAD_PACK;
		await p.engine.pull();
		expect(leadConflicts(await p.pack())).toHaveLength(1);
		expect((await p.db.outbox.toArray()).map((o) => [o.state, o.payload.value])).toEqual([['pending', 4]]);
		expect((await p.db.grants.get(SLUG))!.grant).toBe(grant!.grant);
	});

	it('joined again while the pack was on its way: a lead’s pack for the old grant is not stored', async () => {
		const p = await phone();
		await p.db.packs.clear();
		const engine = new SyncEngine(p.db, SLUG, (async () => {
			await p.db.grants.update(SLUG, { grant: 'grant-2' });
			return Response.json(LEAD_PACK);
		}) as typeof globalThis.fetch);
		await engine.pull();
		expect(await p.db.packs.count()).toBe(0);
	});

	it('an app updated from the last version without leads fetches everything once, though nothing has changed', async () => {
		const p = await phone();
		await p.db.packs.update(SLUG, { pack: PLAIN_PACK, format: 2 });
		const asked: string[] = [];
		const engine = new SyncEngine(p.db, SLUG, (async (url: string) => {
			asked.push(String(url).split('/snapshot')[1]);
			const at = { cursor: 7, serverTime: new Date().toISOString() };
			return Response.json(String(url).includes('since=') ? { ...at, unchanged: true } : { ...LEAD_PACK, ...at });
		}) as typeof globalThis.fetch);
		await engine.pull();
		await engine.pull();
		expect(asked).toEqual(['', '?since=7']);
		expect(leadConflicts(await p.pack())).toHaveLength(1);
	});

	it('a pack from an older server, or fetched by an older app: no lead, and nothing is a correction', async () => {
		const p = await phone();
		p.now.pack = packWith({ scores: [score({ othersReported: undefined, mine: true })], conflicts: undefined });
		await p.db.packs.update(SLUG, { format: PACK_FORMAT - 1 });
		await p.engine.pull();
		expect(leadConflicts(await p.pack())).toBeNull();
		expect(correction({ itemId: ITEM, server: (await p.server())! })).toBe('own');
		expect((await p.db.packs.get(SLUG))!.format).toBe(PACK_FORMAT);
	});
});

describe('what is a correction', () => {
	const row = (over: Partial<ServerScore>) => ({ itemId: ITEM, server: { ...score({ othersReported: undefined }), ...over } as ServerScore });
	it('my own report that nobody else has reported and nobody has decided is changed as usual', () => {
		expect(correction(row({ mine: true }))).toBe('own');
		expect(correction(row({ mine: true, othersReported: true }))).toBe('correct');
		expect(correction(row({ mine: true, decidedBy: 'lead' }))).toBe('correct');
		expect(correction(row({ othersReported: true }))).toBe('correct');
	});
	it('a score a lead has removed can be put back; one that was only withdrawn is reported as usual', () => {
		expect(correction(row({ state: 'void', decidedBy: 'lead' }))).toBe('correct');
		expect(correction(row({ state: 'void' }))).toBe('none');
		expect(correction(undefined)).toBe('none');
		expect(correction({ itemId: ITEM, server: null })).toBe('none');
	});
	it('what HQ has decided, or decides, is HQ’s', () => {
		expect(correction(row({ othersReported: true, decidedBy: 'hq' }))).toBe('hq');
		expect(correction(row({ othersReported: true }), leadConflict({ hqOnly: true }))).toBe('hq');
		const settled = leadConflict({ hqOnly: true, items: [{ itemId: ITEM, open: false, score: null, apart: false }] });
		expect(correction(row({ othersReported: true }), settled)).toBe('correct');
	});
	it('the answer to a report does not forget who has decided', async () => {
		const p = await phone();
		p.now.pack = packWith({ lead: { conflicts: [] }, scores: [score({ decidedBy: 'lead' })] });
		await p.engine.pull();
		await p.reports.save(PATROL, [{ itemId: ITEM, value: 8, style: null }]);
		await p.engine.push();
		expect(await p.server()).toMatchObject({ mine: true, decidedBy: 'lead', othersReported: true });
	});
});

describe('who decides', () => {
	const listed = (over: Partial<PackConflict> = {}): PackConflict => ({
		patrolId: PATROL,
		stationId: STATION,
		own: { at: '2026-05-09T10:20:00.000Z', note: null, values: [{ itemId: ITEM, points: 5, stylePoints: 0 }] },
		others: [{ by: 'Anna', at: '2026-05-09T10:10:00.000Z', values: [{ itemId: ITEM, points: 8, stylePoints: 0 }] }],
		...over
	});
	const view = (conflicts: PackConflict[], decidedBy?: 'hq' | 'lead') =>
		new ReportView({
			slug: SLUG,
			displayName: 'Lea',
			scores: [
				{
					key: scoreKey(SLUG, PATROL, ITEM),
					slug: SLUG,
					patrolId: PATROL,
					itemId: ITEM,
					server: { ...score(), decidedBy } as ServerScore,
					local: null,
					conflict: null,
					problem: null
				}
			],
			outbox: [],
			statuses: [],
			conflicts,
			items: [{ id: ITEM, stationId: STATION }],
			patrols: [{ id: PATROL, number: 12 }]
		});
	it('the lead or HQ, except when HQ has decided something here', () => {
		expect(view([listed()]).conflicts[0].hqOnly).toBe(false);
		expect(view([listed()], 'lead').conflicts[0].hqOnly).toBe(false);
		expect(view([listed({ hqOnly: true })]).conflicts[0].hqOnly).toBe(true);
		expect(view([listed()], 'hq').conflicts[0].hqOnly).toBe(true);
		expect(view([], 'hq').hqDecides(PATROL, [ITEM])).toBe(true);
		expect(view([], 'lead').hqDecides(PATROL, [ITEM])).toBe(false);
		expect([whoDecides(false), whoDecides(true)]).toEqual(['kontrollansvarig eller ledningen', 'ledningen']);
	});
});

describe('the banner', () => {
	const own = (patrolId = PATROL) => ({ patrolId, stationId: STATION, others: [{}] }) as unknown as OpenConflict;
	it('an ordinary volunteer: only about my own reports', () => {
		expect(bannerFor([], null)).toBeNull();
		expect(bannerFor([own()], null)).toMatchObject({ about: 'own', count: 1, patrolId: PATROL });
	});
	it('a lead: every open conflict once, also those I am part of; the first I can decide is linked', () => {
		expect(bannerFor([], [])).toBeNull();
		expect(bannerFor([], [leadConflict()])).toMatchObject({ about: 'station', count: 1, hq: 0 });
		expect(bannerFor([own()], [leadConflict()])).toMatchObject({ count: 1 });
		expect(bannerFor([own(OTHER_PATROL)], [leadConflict()])).toMatchObject({ count: 2 });
		const both = [leadConflict({ hqOnly: true, id: 'a' }), leadConflict({ patrolId: OTHER_PATROL, id: 'b' })];
		expect(bannerFor([], both)).toMatchObject({ count: 2, hq: 1, patrolId: OTHER_PATROL });
	});
	it('conflicts about patrols HQ has deleted are left out', () => {
		expect(leadConflicts(packWith({ patrols: [], lead: { conflicts: [leadConflict()] } }))).toEqual([]);
	});
	it('stays as it was while a score is entered, but says nothing a former lead may not know', () => {
		const one = bannerFor([], [leadConflict()]);
		const mine = bannerFor([own()], null);
		expect(bannerNow(null, one, { still: true, isLead: true })).toBeNull();
		expect(bannerNow(one, null, { still: true, isLead: true })).toBe(one);
		expect(bannerNow(one, null, { still: false, isLead: true })).toBeNull();
		expect(bannerNow(mine, one, { still: true, isLead: true })).toBe(mine);
		const gone = bannerNow(one, mine, { still: true, isLead: false });
		expect(gone).toMatchObject({ about: 'lost', patrolId: null, count: 0 });
		expect(bannerNow(gone, mine, { still: true, isLead: false })).toBe(gone);
		expect(bannerNow(gone, mine, { still: false, isLead: false })).toBe(mine);
	});
});
