/**
 * The volunteer's own reports on the phone (03 §3.3): saving, undoing, withdrawing and dismissing a
 * refused one (PhoneReports), and what state each report is in (ReportView). The same goes for the
 * patrol status set at the start & finish desk. PhoneReports uses only IndexedDB (`db`) and ReportView
 * only the rows it is given, so the rules can be tested with fake-indexeddb (reports.test.ts). Sending
 * is the sync engine's job (sync.ts); when to sync, and what the screens show, is FieldApp's
 * (app.svelte.ts).
 *
 * Phones may hold unsent reports when the app updates: keep the stored rows (db.ts) and the commands
 * (protocol.ts) backward-compatible.
 */
import { evaluate } from '@scouttavling/domain';
import { scoreKey, type FieldDB, type LocalScore, type LocalStatus, type LocalValue, type OutboxRow } from './db.ts';
import { uuidv7, type PatrolStatus } from './protocol.ts';

export interface SaveEntry {
	itemId: string;
	value: number;
	style: number | null;
	note?: string | null;
}

/**
 * The state of a report:
 * - `synced`: sent, and the server has it (also scores from others)
 * - `pending`: waiting to be sent, or for the server's answer
 * - `review`: in quarantine, HQ decides
 * - `problem`: refused by the server (e.g. competition closed)
 * - `conflict`: the server answered that it differs from the score. Only the phone that got that
 *   answer shows it; the first one to report is not told yet (#14)
 */
export type ReportSync = 'synced' | 'pending' | 'review' | 'problem' | 'conflict';

export interface DisplayScore {
	points: number;
	stylePoints: number;
	raw: { value: number; style: number | null };
	state: 'active' | 'void';
	at: number;
	by: string;
	version: number | null;
	sync: ReportSync;
}

/** From fine to needs-attention: a station's state is its worst item's. */
const SYNC_SEVERITY: ReportSync[] = ['synced', 'pending', 'review', 'problem', 'conflict'];
const worstSync = (a: ReportSync, b: ReportSync) => (SYNC_SEVERITY.indexOf(b) > SYNC_SEVERITY.indexOf(a) ? b : a);

const statusKey = (slug: string, patrolId: string) => `${slug}|${patrolId}`;

// ---------- writes ----------

/**
 * Every change is a command in the outbox plus an optimistic local value, written together. Commands
 * are signed when they are sent, so until then an undo simply deletes them.
 */
export class PhoneReports {
	constructor(
		private db: FieldDB,
		private slug: string,
		/** The device clock; the server's offset is added from the last snapshot. */
		private now: () => number = () => Date.now()
	) {}

	/** One save = one command per item, all in one group (one undo). Saves all entries or none. Returns the group id. */
	async save(patrolId: string, entries: SaveEntry[]): Promise<string> {
		const db = this.db;
		const groupId = uuidv7();
		const deviceNow = this.now();
		await db.transaction('rw', db.outbox, db.scores, db.packs, async () => {
			const packRow = await db.packs.get(this.slug);
			const now = deviceNow + (packRow?.offsetMs ?? 0);
			for (const [i, e] of entries.entries()) {
				const def = packRow?.pack.items.find((it) => it.id === e.itemId);
				if (!def) throw new Error('Okänt moment');
				const value = evaluate(def, { value: e.value, style: e.style });
				const style = def.styleEnabled ? e.style : null;
				const key = scoreKey(this.slug, patrolId, e.itemId);
				const cur = await db.scores.get(key);
				const commandId = uuidv7(now + i);
				const local: LocalValue = { value: e.value, style, ...value, state: 'active', at: now, commandId };
				await db.outbox.add({
					commandId,
					slug: this.slug,
					groupId,
					createdAt: now + i,
					type: 'SetScore',
					state: 'pending',
					payload: { patrolId, itemId: e.itemId, value: e.value, style, ...(e.note ? { note: e.note } : {}) },
					...(await this.baseFor(cur)),
					prevLocal: cur?.local ?? serverAsLocal(cur)
				});
				await db.scores.put({ key, slug: this.slug, patrolId, itemId: e.itemId, server: cur?.server ?? null, local, conflict: null, problem: null });
			}
		});
		return groupId;
	}

	/** Takes back what this phone has reported for these items. Scores that are only somebody else's are left alone. Returns the group id. */
	async withdraw(patrolId: string, itemIds: string[]): Promise<string> {
		const db = this.db;
		const groupId = uuidv7();
		const deviceNow = this.now();
		await db.transaction('rw', db.outbox, db.scores, db.packs, async () => {
			const now = deviceNow + ((await db.packs.get(this.slug))?.offsetMs ?? 0);
			for (const [i, itemId] of itemIds.entries()) {
				const cur = await db.scores.get(scoreKey(this.slug, patrolId, itemId));
				if (!cur || (!cur.local && !cur.server?.mine) || cur.local?.state === 'void') continue;
				const commandId = uuidv7(now + i);
				await db.outbox.add({
					commandId,
					slug: this.slug,
					groupId,
					createdAt: now + i,
					type: 'VoidScore',
					state: 'pending',
					payload: { patrolId, itemId },
					...(await this.baseFor(cur)),
					prevLocal: cur.local
				});
				const base = cur.local ?? {
					value: cur.server!.raw.value,
					style: cur.server!.raw.style,
					points: cur.server!.points,
					stylePoints: cur.server!.stylePoints
				};
				await db.scores.put({ ...cur, local: { ...base, state: 'void', at: now, commandId }, conflict: null, problem: null });
			}
		});
		return groupId;
	}

	/** The start & finish desk sets a patrol's status. Returns the group id. */
	async setStatus(patrolId: string, status: PatrolStatus): Promise<string> {
		const db = this.db;
		const groupId = uuidv7();
		const deviceNow = this.now();
		await db.transaction('rw', db.outbox, db.statuses, db.packs, async () => {
			const packRow = await db.packs.get(this.slug);
			const now = deviceNow + (packRow?.offsetMs ?? 0);
			const key = statusKey(this.slug, patrolId);
			const patrol = packRow?.pack.patrols.find((p) => p.id === patrolId);
			const prevStatus = patrol && ((await db.statuses.get(key))?.status ?? patrol.status);
			const commandId = uuidv7(now);
			await db.outbox.add({
				commandId,
				slug: this.slug,
				groupId,
				createdAt: now,
				type: 'SetStatus',
				state: 'pending',
				payload: { patrolId, status },
				baseVersion: null,
				baseFrom: null,
				prevStatus
			});
			await db.statuses.put({ key, slug: this.slug, patrolId, status, commandId, at: now });
		});
		return groupId;
	}

	/**
	 * Undo a save: unsent commands are deleted; signed ones (sent, or about to be) get a compensating
	 * command. A signed withdrawal is not undone. Meant for the latest save: undoing an older one that
	 * was sent would replace what was saved after it. Returns true if there is something new to send.
	 */
	async undo(groupId: string): Promise<boolean> {
		const db = this.db;
		const compensate: OutboxRow[] = [];
		await db.transaction('rw', db.outbox, db.scores, db.statuses, async () => {
			// Read inside the transaction: a command signed a moment ago may be on its way to the server,
			// and deleting it here would leave a score there that the volunteer has undone.
			for (const row of await db.outbox.where('groupId').equals(groupId).toArray()) {
				if (row.jws) compensate.push(row);
				else await this.dropUnsent(row);
			}
		});
		let queued = false;
		for (const row of compensate) {
			const { patrolId } = row.payload;
			if (row.type === 'SetStatus') {
				if (!row.prevStatus) continue;
				await this.setStatus(patrolId, row.prevStatus);
				queued = true;
			} else if (row.type === 'SetScore') {
				const itemId = row.payload.itemId as string;
				const prev = row.prevLocal;
				if (prev?.state === 'active') await this.save(patrolId, [{ itemId, value: prev.value, style: prev.style }]);
				else await this.withdraw(patrolId, [itemId]);
				queued = true;
			}
		}
		return queued;
	}

	/** Reports the server refused: forget them, back to what the server has. */
	async dismissRefused(patrolId: string, itemIds: string[]): Promise<void> {
		const db = this.db;
		await db.transaction('rw', db.scores, async () => {
			for (const itemId of itemIds) {
				const cur = await db.scores.get(scoreKey(this.slug, patrolId, itemId));
				if (cur?.problem) await db.scores.put({ ...cur, local: null, problem: null });
			}
		});
	}

	/** Deletes an unsent command and, if it is still the latest change, goes back to what was there before. */
	private async dropUnsent(row: OutboxRow) {
		const db = this.db;
		await db.outbox.delete(row.commandId);
		if (row.type === 'SetStatus') {
			const key = statusKey(this.slug, row.payload.patrolId);
			if ((await db.statuses.get(key))?.commandId === row.commandId) await db.statuses.delete(key);
			return;
		}
		const key = scoreKey(this.slug, row.payload.patrolId, row.payload.itemId as string);
		const cur = await db.scores.get(key);
		if (cur?.local?.commandId !== row.commandId) return;
		// An earlier report still waiting is shown again. Otherwise the phone shows the server's score, or
		// nothing: an earlier report that was refused, quarantined or in conflict does not come back.
		const prev = row.prevLocal && (await db.outbox.get(row.prevLocal.commandId))?.state === 'pending' ? row.prevLocal : null;
		if (!prev && !cur.server) await db.scores.delete(key);
		else await db.scores.put({ ...cur, local: prev });
	}

	/** Base for a new command on (patrol,item): own unconfirmed command → chain to it; else the server version we saw. */
	private async baseFor(s: LocalScore | undefined): Promise<{ baseVersion: number | null; baseFrom: string | null }> {
		if (s?.conflict) return { baseVersion: s.conflict.version, baseFrom: null };
		if (s?.local) {
			const row = await this.db.outbox.get(s.local.commandId);
			if (row?.state === 'pending') return { baseVersion: null, baseFrom: row.commandId };
		}
		return { baseVersion: s?.server?.version ?? null, baseFrom: null };
	}
}

/** This phone's synced score as an undo target. Undoing a change to somebody else's score takes the report back instead. */
function serverAsLocal(s: LocalScore | undefined): LocalValue | null {
	if (!s?.server?.mine || s.server.state !== 'active') return null;
	return {
		value: s.server.raw.value,
		style: s.server.raw.style,
		points: s.server.points,
		stylePoints: s.server.stylePoints,
		state: 'active',
		at: Date.parse(s.server.at),
		commandId: ''
	};
}

// ---------- reads ----------

/** What the stored rows of one competition mean for the volunteer. Computed from the rows only. */
export class ReportView {
	/** Status changes made on this phone that the server has not confirmed, by patrol. */
	readonly statusOverride: ReadonlyMap<string, LocalStatus>;
	/** Reports waiting (a save with 4 items counts as one). */
	readonly pendingCount: number;
	/** Score items in conflict (not reports: a save with 4 items can count as 4). */
	readonly conflictCount: number;
	/** Score items and patrol statuses the server refused (e.g. competition closed); the reason is in the log. */
	readonly rejectedCount: number;
	private slug: string;
	private displayName: string;
	private scoreByKey: Map<string, LocalScore>;
	private outboxById: Map<string, OutboxRow>;

	constructor(rows: { slug: string; displayName: string; scores: LocalScore[]; outbox: OutboxRow[]; statuses: LocalStatus[] }) {
		const { scores, outbox } = rows;
		this.slug = rows.slug;
		this.displayName = rows.displayName;
		this.scoreByKey = new Map(scores.map((s) => [s.key, s]));
		this.outboxById = new Map(outbox.map((o) => [o.commandId, o]));
		const statusOverride = new Map(rows.statuses.map((s) => [s.patrolId, s]));
		this.statusOverride = statusOverride;
		this.pendingCount = new Set(outbox.filter((o) => o.state === 'pending').map((o) => o.groupId)).size;
		this.conflictCount = scores.filter((s) => s.conflict).length;
		this.rejectedCount =
			scores.filter((s) => !s.conflict && s.problem).length +
			outbox.filter((o) => o.type === 'SetStatus' && o.state === 'rejected' && statusOverride.get(o.payload.patrolId)?.commandId === o.commandId).length;
	}

	/** One item's score: this phone's own unconfirmed report first, else what the server has. */
	score(patrolId: string, itemId: string): DisplayScore | null {
		const s = this.row(patrolId, itemId);
		if (!s) return null;
		if (s.local) {
			const quarantined = this.outboxById.get(s.local.commandId)?.state === 'quarantined';
			return {
				points: s.local.points,
				stylePoints: s.local.stylePoints,
				raw: { value: s.local.value, style: s.local.style },
				state: s.local.state,
				at: s.local.at,
				by: this.displayName,
				version: s.server?.version ?? null,
				sync: s.conflict ? 'conflict' : s.problem ? 'problem' : quarantined ? 'review' : 'pending'
			};
		}
		if (!s.server) return null;
		return {
			points: s.server.points,
			stylePoints: s.server.stylePoints,
			raw: s.server.raw,
			state: s.server.state,
			at: Date.parse(s.server.at),
			by: s.server.by,
			version: s.server.version,
			sync: s.conflict ? 'conflict' : s.problem ? 'problem' : 'synced'
		};
	}

	/** The patrol's result across all of a station's items, or null if not (fully) reported. */
	stationResult(patrolId: string, itemIds: string[]) {
		if (!itemIds.length) return null;
		let points = 0;
		let style = 0;
		let at = 0;
		let by = '';
		let sync: ReportSync = 'synced';
		for (const itemId of itemIds) {
			const d = this.score(patrolId, itemId);
			if (!d || d.state !== 'active') return null;
			points += d.points;
			style += d.stylePoints;
			if (d.at > at) {
				at = d.at;
				by = d.by;
			}
			sync = worstSync(sync, d.sync);
		}
		return { points, style, total: points + style, at, by, sync };
	}

	/**
	 * What there is to show in the log for a patrol at a station: the result (null while incomplete or
	 * removed), the worst sync state, and the server's side of a conflict. null when there is nothing
	 * to show.
	 */
	stationReport(patrolId: string, itemIds: string[]) {
		const parts = itemIds.map((itemId) => ({ s: this.row(patrolId, itemId), d: this.score(patrolId, itemId) }));
		if (!parts.some((x) => x.d)) return null;
		const result = this.stationResult(patrolId, itemIds);
		const voidPending = !result && parts.some((x) => x.d?.state === 'void' && x.d.sync === 'pending');
		const conflict = parts.find((x) => x.s?.conflict)?.s?.conflict ?? null;
		const problem = parts.find((x) => x.s?.problem)?.s?.problem ?? null;
		if (!result && !voidPending && !conflict && !problem) return null;
		const sync: ReportSync = conflict ? 'conflict' : problem ? 'problem' : parts.reduce<ReportSync>((w, x) => (x.d ? worstSync(w, x.d.sync) : w), 'synced');
		/** This phone has something to change or take back. */
		const mine = parts.some((x) => (x.s?.local ? x.s.local.state === 'active' : x.s?.server?.mine));
		return { result, sync, voidPending, conflict, problem, mine, at: Math.max(...parts.map((x) => x.d?.at ?? 0)) };
	}

	private row(patrolId: string, itemId: string): LocalScore | undefined {
		return this.scoreByKey.get(scoreKey(this.slug, patrolId, itemId));
	}
}
