/**
 * The field app's sync engine (03 §3.4, contract C1): signs pending commands in order, sends them,
 * applies the server's results to the local projection, sends read receipts and pulls the station
 * pack. Everything it needs is in IndexedDB (`db`) plus the transport (`fetch`), so it can be tested
 * with fake-indexeddb and a stub fetch (sync.test.ts). Scheduling, backoff and UI state stay in
 * FieldApp (app.svelte.ts).
 */
import { MAX_BATCH, sha256b64url, signCommand, type CommandBody, type CommandResult, type PatrolStatus } from './protocol.ts';
import { tellsRemoval } from './reports.ts';
import { PACK_FORMAT, scoreKey, type FieldDB, type LocalScore, type OutboxRow, type Pack, type ServerScore } from './db.ts';

/** The grant no longer works (expired, disconnected, replaced): the UI asks the volunteer to re-join. */
export class AuthError extends Error {}

export class SyncEngine {
	constructor(
		private db: FieldDB,
		private slug: string,
		private fetch: typeof globalThis.fetch = (...a) => globalThis.fetch(...a)
	) {}

	/** One full round: push, read receipts, pull, prune. Throws AuthError or a network error. */
	async run() {
		await this.push();
		await this.flushReads();
		await this.pull();
		await this.pruneOutbox();
	}

	/** Throws on every answer but a good one. */
	async request(path: string, init?: RequestInit): Promise<Response> {
		const res = await this.call(path, init);
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return res;
	}

	/** With the grant. Throws AuthError when it no longer works; other refusals are the caller's to read. */
	async call(path: string, init?: RequestInit): Promise<Response> {
		const grant = await this.db.grants.get(this.slug);
		if (!grant) throw new AuthError('Telefonen är inte kopplad till kontrollen. Skanna inbjudan igen.');
		const res = await this.fetch(`/api/v1/field/${this.slug}${path}`, {
			...init,
			headers: { authorization: `Grant ${grant.grant}`, 'content-type': 'application/json' },
			cache: 'no-store'
		});
		if (res.status === 401) {
			const body = await res.json().catch(() => ({ message: '' }));
			throw new AuthError(authMessage(String(body.message ?? '')));
		}
		return res;
	}

	/** Signs pending commands in order and sends them, ≤100 per batch. */
	async push(signal?: AbortSignal) {
		const db = this.db;
		for (let round = 0; round < 20; round++) {
			const pending = await db.outbox.where('[slug+state]').equals([this.slug, 'pending']).sortBy('createdAt');
			if (!pending.length) return;
			const batch: string[] = [];
			for (const row of pending.slice(0, MAX_BATCH)) {
				if (!row.jws) {
					let baseVersion = row.baseVersion;
					if (row.baseFrom) {
						const ref = await db.outbox.get(row.baseFrom);
						// Wait for the earlier command's result, but only for THIS row: with a clock that stepped back
						// the earlier one can sort after this one, and stopping here would block it (and all later
						// reports) forever. It is signed and sent in this round; this row follows in the next one.
						if (ref && !ref.result) continue;
						// A comment is about the whole station, so what a report waited for can concern another item.
						const r = ref?.payload.itemId === row.payload.itemId ? ref?.result : undefined;
						if (r && (r.result === 'accepted' || r.result === 'duplicate') && r.version !== undefined) baseVersion = r.version;
						else if (r?.result === 'conflict') baseVersion = r.server.version;
					}
					const signed = await this.sign(row, baseVersion);
					if (!signed) continue;
					row.jws = signed;
				}
				batch.push(row.jws);
			}
			if (!batch.length) return;
			const res = await this.request('/sync/commands', { method: 'POST', body: JSON.stringify({ commands: batch }), signal });
			const { results } = (await res.json()) as { results: CommandResult[] };
			await this.applyResults(results);
		}
	}

	async sign(row: OutboxRow, baseVersion: number | null): Promise<string | null> {
		const db = this.db;
		const grant = (await db.grants.get(this.slug))!;
		const body = {
			commandId: row.commandId,
			deviceId: grant.deviceId,
			deviceSeq: grant.nextSeq,
			baseVersion,
			type: row.type,
			payload: row.payload,
			clientNow: new Date(row.createdAt).toISOString(),
			prev: grant.lastHash
		} as CommandBody;
		const jws = await signCommand(grant.privateKey, body);
		const hash = await sha256b64url(jws);
		let ok = false;
		await db.transaction('rw', db.grants, db.outbox, async () => {
			const g = await db.grants.get(this.slug);
			const cur = await db.outbox.get(row.commandId);
			if (!g || !cur || cur.jws || g.nextSeq !== grant.nextSeq) return; // undone meanwhile
			await db.grants.update(this.slug, { nextSeq: g.nextSeq + 1, lastHash: hash });
			await db.outbox.update(row.commandId, { jws, deviceSeq: body.deviceSeq, baseVersion, sentAt: Date.now() });
			ok = true;
		});
		return ok ? jws : null;
	}

	/**
	 * Settled reports (accepted or duplicate) older than two hours leave the outbox: it is reread on
	 * every change, and after a long day it would hold thousands of signed rows. Kept: everything that
	 * still needs attention (pending, conflict, rejected, quarantined, or about a removed patrol until the
	 * volunteer has read that) and any row a waiting report builds on (its result is that report's version base).
	 */
	async pruneOutbox() {
		const db = this.db;
		const cutoff = Date.now() - 2 * 3600_000;
		await db.transaction('rw', db.outbox, async () => {
			const rows = await db.outbox.where('slug').equals(this.slug).toArray();
			const needed = new Set(rows.filter((r) => r.state === 'pending' && r.baseFrom).map((r) => r.baseFrom!));
			const old = rows.filter(
				(r) => (r.state === 'accepted' || r.state === 'duplicate') && r.createdAt < cutoff && !needed.has(r.commandId) && !tellsRemoval(r)
			);
			if (old.length) await db.outbox.bulkDelete(old.map((r) => r.commandId));
		});
	}

	async applyResults(results: CommandResult[]) {
		const db = this.db;
		const displayName = (await db.grants.get(this.slug))?.displayName ?? '';
		await db.transaction('rw', db.outbox, db.scores, db.statuses, db.packs, async () => {
			for (const r of results) {
				const row = await db.outbox.get(r.commandId);
				if (!row) continue;
				await db.outbox.update(row.commandId, { state: r.result, result: r });
				if (row.type === 'SetStatus') {
					if (r.result === 'accepted' || r.result === 'duplicate') {
						const pr = await db.packs.get(this.slug);
						if (pr) {
							const patrols = pr.pack.patrols.map((p) => (p.id === row.payload.patrolId ? { ...p, status: row.payload.status as PatrolStatus } : p));
							await db.packs.put({ ...pr, pack: { ...pr.pack, patrols } });
						}
						const k = `${this.slug}|${row.payload.patrolId}`;
						const st = await db.statuses.get(k);
						if (st?.commandId === row.commandId) await db.statuses.delete(k);
					}
					continue;
				}
				if (r.result !== 'rejected' && r.result !== 'quarantined') await this.updatePackConflict(row);
				if (row.type === 'SetNote') continue; // says nothing about the score
				const key = scoreKey(this.slug, row.payload.patrolId, row.payload.itemId as string);
				const cur = await db.scores.get(key);
				if (!cur) continue;
				const mine = cur.local?.commandId === row.commandId;
				if (r.result === 'accepted' || r.result === 'duplicate') {
					if (!mine) {
						// Taken back, and then reported again: the new report must not be mistaken for a change to it.
						if (row.type === 'VoidScore' && cur.server) await db.scores.put({ ...cur, server: { ...cur.server, mine: false, own: undefined } });
						continue;
					}
					const l = cur.local!;
					const at = new Date(l.at).toISOString();
					const raw = { value: l.value, style: l.style };
					await db.scores.put({
						...cur,
						server: {
							points: l.points,
							stylePoints: l.stylePoints,
							raw,
							state: l.state,
							version: r.version ?? cur.server?.version ?? 1,
							at,
							by: displayName,
							mine: l.state === 'active',
							fromMe: l.state === 'active',
							...decided(cur.server),
							...(l.state === 'active' ? { own: { points: l.points, stylePoints: l.stylePoints, raw, at } } : {})
						},
						local: null,
						conflict: null,
						problem: null
					});
				} else if (r.result === 'conflict') {
					if (mine) await db.scores.put({ ...cur, conflict: r.server });
				} else if (r.result === 'rejected') {
					if (mine) await db.scores.put({ ...cur, problem: r.reason });
				}
			}
		});
	}

	/**
	 * The server has taken a command: this phone's side of the conflict in the pack follows at once, so
	 * nothing old is shown until the next pull (which a comment alone does not cause).
	 */
	private async updatePackConflict(row: OutboxRow) {
		const pr = await this.db.packs.get(this.slug);
		const { patrolId, itemId, note } = row.payload as { patrolId: string; itemId: string; note?: string | null };
		const stationId = pr?.pack.items.find((i) => i.id === itemId)?.stationId;
		if (!pr?.pack.conflicts?.length || !stationId) return;
		const local = (await this.db.scores.get(scoreKey(this.slug, patrolId, itemId)))?.local;
		const conflicts = pr.pack.conflicts.flatMap((c) => {
			if (c.patrolId !== patrolId || c.stationId !== stationId) return [c];
			const own = { ...c.own };
			if (row.type === 'SetNote' || note) own.note = note ?? null;
			if (row.type === 'VoidScore') own.values = own.values.filter((v) => v.itemId !== itemId);
			if (row.type === 'SetScore' && local?.commandId === row.commandId)
				own.values = [...own.values.filter((v) => v.itemId !== itemId), { itemId, points: local.points, stylePoints: local.stylePoints }];
			return own.values.length ? [{ ...c, own }] : [];
		});
		await this.db.packs.put({ ...pr, pack: { ...pr.pack, conflicts } });
	}

	async flushReads() {
		const db = this.db;
		const reads = await db.reads.where('slug').equals(this.slug).toArray();
		for (const r of reads) {
			try {
				await this.request('/messages/read', { method: 'POST', body: JSON.stringify({ messageId: r.messageId }) });
			} catch (e) {
				if (!(e instanceof Error && e.message === 'HTTP 404')) throw e;
			}
			await db.reads.delete(r.key);
		}
	}

	async pull(signal?: AbortSignal) {
		const db = this.db;
		const grant = (await db.grants.get(this.slug))?.grant;
		const before = await db.packs.get(this.slug);
		const since = before?.format === PACK_FORMAT ? before.cursor : undefined;
		const t0 = Date.now();
		const res = await this.request(`/snapshot${since !== undefined ? `?since=${since}` : ''}`, { signal });
		const snap = (await res.json()) as Pack | { unchanged: true; cursor: number; serverTime: string };
		const t1 = Date.now();
		const offsetMs = Date.parse(snap.serverTime) - (t0 + t1) / 2;
		const cur = await db.packs.get(this.slug);
		if (snap.unchanged) {
			// Nothing that concerns this phone changed: move the cursor on, so the next check starts here.
			if (cur) {
				await db.packs.update(this.slug, { offsetMs, fetchedAt: t1, cursor: Math.max(cur.cursor, snap.cursor) });
				await this.dropOldNotices(cur.pack);
			}
			return;
		}
		const pack = snap as Pack;
		await db.transaction('rw', db.grants, db.packs, db.scores, db.outbox, async () => {
			// The volunteer removed the competition, or joined again, while this was on its way: an answer to
			// the old grant must not bring the patrol list back.
			if (!grant || (await db.grants.get(this.slug))?.grant !== grant) return;
			await db.packs.put({ slug: this.slug, pack, cursor: pack.cursor, fetchedAt: t1, offsetMs, format: PACK_FORMAT });
			// Only rows that changed: rewriting all of them on every pack re-renders the whole station.
			const existing = new Map((await db.scores.where('slug').equals(this.slug).toArray()).map((r) => [r.key, r]));
			const changed = [];
			for (const s of pack.scores) {
				const key = scoreKey(this.slug, s.patrolId, s.itemId);
				const local = existing.get(key);
				// The conflict this phone's report was part of is over: show what counts.
				const settled = !!local?.conflict && !s.contested;
				const server: ServerScore = {
					points: s.points,
					stylePoints: s.stylePoints,
					raw: s.raw,
					state: s.state,
					version: s.version,
					at: s.madeAt ?? s.at,
					by: s.by,
					mine: s.mine,
					...(s.own ? { own: s.own } : {}),
					...(s.fromMe === undefined ? {} : { fromMe: s.fromMe }),
					...decided(s)
				};
				if (local?.server && !settled && sameRow(local.server, server)) continue;
				changed.push({
					key,
					slug: this.slug,
					patrolId: s.patrolId,
					itemId: s.itemId,
					server,
					local: settled ? null : (local?.local ?? null),
					conflict: settled ? null : (local?.conflict ?? null),
					problem: local?.problem ?? null
				});
			}
			if (changed.length) await db.scores.bulkPut(changed);
			await this.dropGone(pack, [...existing.values()]);
			await this.dropOldNotices(pack);
		});
	}

	/** Patrols in the pack just checked with the server are not removed, or no longer: there is nothing left to tell. */
	private async dropOldNotices(pack: Pack) {
		await this.db.outbox
			.where('slug')
			.equals(this.slug)
			.and((r) => tellsRemoval(r) && pack.patrols.some((p) => p.id === r.payload.patrolId))
			.modify({ removalSeen: true });
	}

	/**
	 * Rows for scores the server no longer has (the patrol is removed, or the phone changed station): nothing
	 * else would ever clear a conflict in them. What the volunteer reported and the server has not taken stays.
	 */
	private async dropGone(pack: Pack, rows: LocalScore[]) {
		const db = this.db;
		const has = new Set(pack.scores.map((s) => scoreKey(this.slug, s.patrolId, s.itemId)));
		const gone = rows.filter((r) => !has.has(r.key));
		if (!gone.length) return;
		const unsettled = await db.outbox
			.where('slug')
			.equals(this.slug)
			.and((o) => o.state === 'pending' || o.state === 'rejected' || o.state === 'quarantined')
			.toArray();
		const waiting = new Set(
			unsettled.filter((o) => o.state === 'pending' && o.type !== 'SetStatus').map((o) => scoreKey(this.slug, o.payload.patrolId, o.payload.itemId as string))
		);
		const ids = new Set(unsettled.map((o) => o.commandId));
		for (const r of gone) {
			const kept = waiting.has(r.key) || !!r.problem || (!!r.local && ids.has(r.local.commandId));
			if (!kept) await db.scores.delete(r.key);
			else if (r.conflict) await db.scores.put({ ...r, conflict: null });
		}
	}
}

/** The answer to a report says nothing about these: they stay as the last pack had them. */
const decided = (s: Pick<ServerScore, 'decidedBy' | 'othersReported'> | null) => ({
	...(s?.decidedBy ? { decidedBy: s.decidedBy } : {}),
	...(s?.othersReported ? { othersReported: s.othersReported } : {})
});

const sameRow = (a: ServerScore, b: ServerScore) =>
	a.version === b.version &&
	a.state === b.state &&
	a.by === b.by &&
	a.mine === b.mine &&
	a.fromMe === b.fromMe &&
	a.decidedBy === b.decidedBy &&
	a.othersReported === b.othersReported &&
	a.at === b.at &&
	a.own?.points === b.own?.points &&
	a.own?.stylePoints === b.own?.stylePoints &&
	a.own?.at === b.own?.at &&
	a.own?.raw.value === b.own?.raw.value;

function authMessage(raw: string): string {
	if (raw.startsWith('grant_expired')) return 'Behörigheten har gått ut. Skanna inbjudan igen. Osända rapporter finns kvar i telefonen.';
	if (raw.startsWith('grant_')) return 'Telefonen är inte längre kopplad till kontrollen. Skanna inbjudan igen.';
	return raw || 'Behörigheten fungerar inte';
}
