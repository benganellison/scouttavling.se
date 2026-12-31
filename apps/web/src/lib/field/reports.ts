/**
 * The volunteer's own reports on the phone (03 §3.3): saving, undoing, withdrawing, commenting and
 * dismissing a refused one (PhoneReports), and what state each report is in, with the conflicts it is
 * part of (ReportView). The same goes for the patrol status set at the start & finish desk.
 * PhoneReports uses only IndexedDB (`db`) and ReportView only the rows it is given, so the rules can be
 * tested with fake-indexeddb (reports.test.ts). Sending is the sync engine's job (sync.ts); when to
 * sync, and what the screens show, is FieldApp's (app.svelte.ts).
 *
 * Phones may hold unsent reports when the app updates: keep the stored rows (db.ts) and the commands
 * (protocol.ts) backward-compatible.
 */
import { evaluate, sameScore, type ScoreValue } from '@scouttavling/domain';
import { scoreKey, type FieldDB, type LocalScore, type LocalStatus, type LocalValue, type OutboxRow, type PackRow, type ServerScore } from './db.ts';
import { uuidv7, type OwnReport, type PackConflict, type PatrolStatus, type ReportedValue } from './protocol.ts';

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
 * - `conflict`: it differs from somebody else's report or from a decision, and nobody has decided
 *   between them yet. The pack tells every phone involved; the one that reported last also gets it as
 *   the server's answer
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

/**
 * Pending commands in the order they were made: by time, but never before the save (all its items)
 * they build on, since the clock may have stepped back in between.
 */
function inOrder(rows: OutboxRow[]): OutboxRow[] {
	const sorted = rows.toSorted((a, b) => a.createdAt - b.createdAt);
	const byId = new Map(rows.map((r) => [r.commandId, r]));
	const out = new Set<OutboxRow>();
	const add = (r: OutboxRow) => {
		if (out.has(r)) return;
		const base = r.baseFrom && byId.get(r.baseFrom);
		if (base) sorted.filter((x) => x.groupId === base.groupId).forEach(add);
		out.add(r);
	};
	sorted.forEach(add);
	return [...out];
}

/** Is the command about a report on one of these items? */
export const concerns = (row: OutboxRow, patrolId: string, itemIds: string[]) =>
	row.type !== 'SetStatus' && row.payload.patrolId === patrolId && itemIds.includes(row.payload.itemId as string);

/** This phone's active report as the server has it. Rows from before `own` was stored: the score, if it is this phone's. */
function sentReport(s: LocalScore | undefined): OwnReport | null {
	if (!s?.server?.mine) return null;
	if (s.server.own) return s.server.own;
	const { state, points, stylePoints, raw, at } = s.server;
	return state === 'active' ? { points, stylePoints, raw, at } : null;
}

/** The score is this phone's report. Rows from before `fromMe` was stored: it is when they say the same. */
const isOwnScore = (s: ServerScore) => s.fromMe ?? (s.mine && (!s.own || sameScore(s.own, s)));

/** The server has saved it, and answered that the patrol is removed, which the volunteer has not read yet. */
export const tellsRemoval = (r: OutboxRow) => !r.removalSeen && !!r.result && 'patrolRemoved' in r.result && !!r.result.patrolRemoved;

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

	/**
	 * One save = one command per item, all in one group (one undo). Saves all entries or none. Returns the
	 * group id. `number`: the patrol's, for one that has left the pack while the score was being entered.
	 */
	async save(patrolId: string, entries: SaveEntry[], number?: number): Promise<string> {
		const db = this.db;
		const groupId = uuidv7();
		const deviceNow = this.now();
		await db.transaction('rw', db.outbox, db.scores, db.packs, async () => {
			const packRow = await this.packRow();
			const now = deviceNow + packRow.offsetMs;
			const stations = new Set(entries.map((e) => packRow.pack.items.find((it) => it.id === e.itemId)?.stationId));
			const atStation = packRow.pack.items.filter((it) => stations.has(it.stationId)).map((it) => it.id);
			const queue = await this.queued(patrolId, atStation);
			if (entries.some((e) => e.note)) await this.dropRefusedNotes(patrolId, atStation);
			const named = await this.numberOf(patrolId, packRow, number);
			for (const [i, e] of entries.entries()) {
				const def = packRow.pack.items.find((it) => it.id === e.itemId);
				if (!def) throw new Error('Okänt moment');
				const value = evaluate(def, { value: e.value, style: e.style });
				const style = def.styleEnabled ? e.style : null;
				const key = scoreKey(this.slug, patrolId, e.itemId);
				const cur = await db.scores.get(key);
				const commandId = uuidv7(now + i);
				const local: LocalValue = { value: e.value, style, ...value, state: 'active', at: await this.madeAt(cur, now), commandId };
				await db.outbox.add({
					commandId,
					slug: this.slug,
					groupId,
					createdAt: now + i,
					type: 'SetScore',
					state: 'pending',
					payload: { patrolId, itemId: e.itemId, value: e.value, style, ...(e.note ? { note: e.note } : {}) },
					...named,
					...(await this.baseFor(cur, queue)),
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
			const packRow = await this.packRow();
			const now = deviceNow + packRow.offsetMs;
			const named = await this.numberOf(patrolId, packRow);
			const queue = await this.queued(patrolId, itemIds);
			await this.dropRefusedNotes(patrolId, itemIds);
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
					...named,
					...(await this.baseFor(cur, queue)),
					prevLocal: cur.local
				});
				const sent = sentReport(cur) ?? cur.server!;
				const base = cur.local ?? { value: sent.raw.value, style: sent.raw.style, points: sent.points, stylePoints: sent.stylePoints };
				await db.scores.put({ ...cur, local: { ...base, state: 'void', at: now, commandId }, conflict: null, problem: null });
			}
		});
		return groupId;
	}

	/**
	 * Writes, changes or (empty) clears the comment on this phone's report at the station `itemIds`
	 * belong to. It leaves the report as it is, and there is nothing to undo: it is written again.
	 */
	async setNote(patrolId: string, itemIds: string[], note: string): Promise<void> {
		const db = this.db;
		const deviceNow = this.now();
		await db.transaction('rw', db.outbox, db.scores, db.packs, async () => {
			const packRow = await this.packRow();
			const now = deviceNow + packRow.offsetMs;
			let itemId: string | null = null;
			for (const id of itemIds) {
				const cur = await db.scores.get(scoreKey(this.slug, patrolId, id));
				const own = cur && (await this.isWithServer(cur)) ? cur.local!.state === 'active' : sentReport(cur) !== null;
				if (own) itemId ??= id;
			}
			if (!itemId) throw new Error('Det finns ingen egen rapport att kommentera');
			await this.dropRefusedNotes(patrolId, itemIds);
			const commandId = uuidv7(now);
			await db.outbox.add({
				commandId,
				slug: this.slug,
				groupId: uuidv7(),
				createdAt: now,
				type: 'SetNote',
				state: 'pending',
				payload: { patrolId, itemId, note: note.trim() || null },
				...(await this.numberOf(patrolId, packRow)),
				baseVersion: null,
				// After everything else about the report: it may not have reached the server yet.
				baseFrom: (await this.queued(patrolId, itemIds)).at(-1)?.commandId ?? null
			});
		});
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
				...(await this.numberOf(patrolId, packRow)),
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
				if (prev?.state === 'active') await this.save(patrolId, [{ itemId, value: prev.value, style: prev.style }], row.patrolNumber);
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

	/** The volunteer has read that these patrols are removed. */
	async dismissRemoved(patrolIds: string[]): Promise<void> {
		await this.db.outbox
			.where('slug')
			.equals(this.slug)
			.and((r) => tellsRemoval(r) && patrolIds.includes(r.payload.patrolId))
			.modify({ removalSeen: true });
	}

	/** Forgets what the server refused about a patrol that is not in the pack, at every station (ReportView.gone). */
	async dismissGone(patrolId: string): Promise<void> {
		const db = this.db;
		await db.transaction('rw', db.scores, db.statuses, db.outbox, async () => {
			await db.scores
				.where('slug')
				.equals(this.slug)
				.and((s) => s.patrolId === patrolId && !!s.problem)
				.delete();
			const status = await db.statuses.get(statusKey(this.slug, patrolId));
			if (status && (await db.outbox.get(status.commandId))?.state !== 'pending') await db.statuses.delete(status.key);
		});
	}

	/** The patrol's number, to store with a command about it. */
	private async numberOf(patrolId: string, packRow: PackRow | undefined, known?: number): Promise<{ patrolNumber?: number }> {
		const inPack = packRow?.pack.patrols.find((p) => p.id === patrolId)?.number ?? known;
		if (inPack !== undefined) return { patrolNumber: inPack };
		const earlier = await this.db.outbox
			.where('slug')
			.equals(this.slug)
			.and((r) => r.payload.patrolId === patrolId && r.patrolNumber !== undefined)
			.first();
		return earlier ? { patrolNumber: earlier.patrolNumber } : {};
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

	/** Throws when the pack is gone: the phone has just lost its access, and its reports with it (forgetCompetition). */
	private async packRow(): Promise<PackRow> {
		const row = await this.db.packs.get(this.slug);
		if (!row) throw new Error('Kontrollens uppgifter finns inte kvar i telefonen');
		return row;
	}

	/** What waits to be sent about this phone's report, oldest first. */
	private async queued(patrolId: string, itemIds: string[]): Promise<OutboxRow[]> {
		const pending = await this.db.outbox.where('[slug+state]').equals([this.slug, 'pending']).toArray();
		return inOrder(pending.filter((r) => concerns(r, patrolId, itemIds)));
	}

	/** A comment that did not get through is forgotten when a new one is written, or its report is withdrawn. */
	private async dropRefusedNotes(patrolId: string, itemIds: string[]) {
		await this.db.outbox
			.where('slug')
			.equals(this.slug)
			.and((r) => r.type === 'SetNote' && (r.state === 'rejected' || r.state === 'quarantined') && concerns(r, patrolId, itemIds))
			.delete();
	}

	/** The local value is with the server, or on its way: not refused, and not in quarantine. */
	private async isWithServer(s: LocalScore): Promise<boolean> {
		if (!s.local || s.problem) return false;
		return (await this.db.outbox.get(s.local.commandId))?.state !== 'quarantined';
	}

	/** Changing a report keeps the time it was made. A new one, also after a withdrawal, is made now. */
	private async madeAt(s: LocalScore | undefined, now: number): Promise<number> {
		if (s && (await this.isWithServer(s))) return s.local!.state === 'active' ? s.local!.at : now;
		const sent = sentReport(s);
		return sent ? Date.parse(sent.at) : now;
	}

	/**
	 * Base for a new command on (patrol,item): own unconfirmed command → chain to it; else the server
	 * version we saw. `queue`: what already waits about the report. A comment in it goes first, or it
	 * could end up on top of what is written now.
	 */
	private async baseFor(s: LocalScore | undefined, queue: OutboxRow[]): Promise<{ baseVersion: number | null; baseFrom: string | null }> {
		const base = await this.scoreBase(s);
		const note = queue.findLast((r) => r.type === 'SetNote');
		let r = queue.find((x) => x.commandId === base.baseFrom);
		while (r && r !== note) r = queue.find((x) => x.commandId === r!.baseFrom);
		return note && !r ? { ...base, baseFrom: note.commandId } : base;
	}

	private async scoreBase(s: LocalScore | undefined): Promise<{ baseVersion: number | null; baseFrom: string | null }> {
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
	const r = sentReport(s);
	if (!r) return null;
	return { value: r.raw.value, style: r.raw.style, points: r.points, stylePoints: r.stylePoints, state: 'active', at: Date.parse(r.at), commandId: '' };
}

// ---------- reads ----------

const byNumber = (a: { number: number | null }, b: { number: number | null }) => (a.number ?? Infinity) - (b.number ?? Infinity) || 0;

/** The volunteer's comment, for the station's leads and HQ. `refused`: it did not get through, and `text` is what was written. */
export interface Comment {
	text: string;
	state: 'none' | 'waiting' | 'saved' | 'refused';
}

/** An open conflict this phone has a report in. */
export interface OpenConflict {
	patrolId: string;
	/** Null when the phone does not know (a pack from an older app). */
	stationId: string | null;
	/** `waiting`: changed on the phone, and not sent yet. */
	own: { at: number; values: ReportedValue[]; waiting: boolean };
	/** Null until the server has told: an older one never does. */
	others: { by: string; at: number; values: ReportedValue[] }[] | null;
	/** Null when the server may not know about comments. */
	comment: Comment | null;
	/** Only HQ can decide it, no station lead. */
	hqOnly: boolean;
}

/** What is already reported, for the volunteer about to report the same patrol. */
export interface EarlierReport {
	by: 'me' | 'other';
	name: string;
	points: number;
	stylePoints: number;
	at: number;
}

/** Patrols that were removed when this phone's reports about them arrived, by number. */
export interface RemovedNotice {
	/** `number` null: reported with an older app. */
	patrols: { id: string; number: number | null }[];
	/** Saves, not score items. */
	reports: number;
}

/** What the server has not taken about a patrol that is not in the pack: no row in the log is about it. */
export interface GoneReport {
	patrolId: string;
	number: number | null;
	/** Null when there are no points to show: a withdrawal, or a status. */
	points: number | null;
	stylePoints: number | null;
	/** Set at the start & finish desk. */
	status: PatrolStatus | null;
	waiting: boolean;
	/** In quarantine. */
	review: boolean;
	/** Why the server refused it. */
	problem: string | null;
}

/** What the stored rows of one competition mean for the volunteer. Computed from the rows only. */
export class ReportView {
	/** Status changes made on this phone that the server has not confirmed, by patrol. */
	readonly statusOverride: ReadonlyMap<string, LocalStatus>;
	/** Reports waiting (a save with 4 items counts as one). Not comments on their own: `pendingNoteCount`. */
	readonly pendingCount: number;
	readonly pendingNoteCount: number;
	/** Open conflicts this phone has a report in: one per patrol and station. */
	readonly conflicts: readonly OpenConflict[];
	readonly conflictCount: number;
	/** Score items and patrol statuses the server refused (e.g. competition closed); the reason is in the log. */
	readonly rejectedCount: number;
	/** Null when there is nothing to tell. */
	readonly removedNotice: RemovedNotice | null;
	/** By patrol number. */
	readonly gone: readonly GoneReport[];
	private slug: string;
	private displayName: string;
	private scoreByKey: Map<string, LocalScore>;
	private outboxById: Map<string, OutboxRow>;
	private stationOf: Map<string, string>;
	private conflictByKey: Map<string, OpenConflict>;

	/** `conflicts`, `items` and `patrols` are the pack's; a pack from an older server or app has no conflicts. */
	constructor(rows: {
		slug: string;
		displayName: string;
		scores: LocalScore[];
		outbox: OutboxRow[];
		statuses: LocalStatus[];
		conflicts?: PackConflict[];
		items?: { id: string; stationId: string }[];
		patrols?: { id: string; number: number }[];
	}) {
		const { scores, outbox } = rows;
		this.slug = rows.slug;
		this.displayName = rows.displayName;
		this.scoreByKey = new Map(scores.map((s) => [s.key, s]));
		this.outboxById = new Map(outbox.map((o) => [o.commandId, o]));
		const statusOverride = new Map(rows.statuses.map((s) => [s.patrolId, s]));
		this.statusOverride = statusOverride;
		const pending = outbox.filter((o) => o.state === 'pending');
		this.pendingCount = new Set(pending.filter((o) => o.type !== 'SetNote').map((o) => o.groupId)).size;
		this.pendingNoteCount = pending.filter((o) => o.type === 'SetNote').length;
		this.stationOf = new Map((rows.items ?? []).map((i) => [i.id, i.stationId]));
		// A conflict about a patrol that HQ has deleted has nothing to show, and nothing to do.
		const patrolIds = rows.patrols && new Set(rows.patrols.map((p) => p.id));
		this.conflictByKey = this.openConflicts(rows.conflicts ?? [], patrolIds ? scores.filter((s) => patrolIds.has(s.patrolId)) : scores, outbox);
		this.conflicts = [...this.conflictByKey.values()];
		this.conflictCount = this.conflicts.length;
		this.rejectedCount =
			scores.filter((s) => !s.conflict && s.problem).length +
			outbox.filter((o) => o.type === 'SetStatus' && o.state === 'rejected' && statusOverride.get(o.payload.patrolId)?.commandId === o.commandId).length;
		const numberOf = this.numbers(rows.patrols ?? []);
		this.removedNotice = this.noticeOf(outbox, numberOf);
		this.gone = patrolIds ? this.goneReports(scores, patrolIds, numberOf) : [];
	}

	/** By patrol, its number: as in the pack, else as stored with a command about it. */
	private numbers(patrols: { id: string; number: number }[]): (patrolId: string) => number | null {
		const stored = [...this.outboxById.values()].flatMap((o) => (o.patrolNumber === undefined ? [] : [[o.payload.patrolId, o.patrolNumber] as const]));
		const known = new Map([...stored, ...patrols.map((p) => [p.id, p.number] as const)]);
		return (id) => known.get(id) ?? null;
	}

	private noticeOf(outbox: OutboxRow[], numberOf: (patrolId: string) => number | null): RemovedNotice | null {
		const told = outbox.filter(tellsRemoval);
		if (!told.length) return null;
		const patrols = [...new Set(told.map((o) => o.payload.patrolId))].map((id) => ({ id, number: numberOf(id) }));
		return { patrols: patrols.sort(byNumber), reports: new Set(told.map((o) => o.groupId)).size };
	}

	private goneReports(scores: LocalScore[], inPack: Set<string>, numberOf: (patrolId: string) => number | null): GoneReport[] {
		const out = new Map<string, GoneReport>();
		const add = (patrolId: string, commandId: string, problem: string | null, what: Pick<GoneReport, 'points' | 'stylePoints' | 'status'>) => {
			const state = this.outboxById.get(commandId)?.state;
			const [waiting, review] = [state === 'pending', state === 'quarantined'];
			if (inPack.has(patrolId) || (!waiting && !review && !problem)) return;
			const r = out.get(patrolId);
			out.set(patrolId, {
				patrolId,
				number: numberOf(patrolId),
				points: what.points === null ? (r?.points ?? null) : (r?.points ?? 0) + what.points,
				stylePoints: what.stylePoints === null ? (r?.stylePoints ?? null) : (r?.stylePoints ?? 0) + what.stylePoints,
				status: what.status ?? r?.status ?? null,
				waiting: waiting || !!r?.waiting,
				review: review || !!r?.review,
				problem: problem ?? r?.problem ?? null
			});
		};
		for (const { patrolId, local, problem } of scores) {
			if (!local) continue;
			const points = local.state === 'active' ? local : { points: null, stylePoints: null };
			add(patrolId, local.commandId, problem, { points: points.points, stylePoints: points.stylePoints, status: null });
		}
		for (const { patrolId, commandId, status } of this.statusOverride.values()) {
			const r = this.outboxById.get(commandId)?.result;
			add(patrolId, commandId, r?.result === 'rejected' ? r.reason : null, { points: null, stylePoints: null, status });
		}
		return [...out.values()].sort(byNumber);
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
			sync: s.conflict || this.differs(s) ? 'conflict' : s.problem ? 'problem' : 'synced'
		};
	}

	/** What this phone itself has reported for an item, whether or not it is the score. Null after a withdrawal. */
	own(patrolId: string, itemId: string): (ScoreValue & { raw: OwnReport['raw']; at: number }) | null {
		const s = this.row(patrolId, itemId);
		if (s?.local) {
			const { state, points, stylePoints, value, style, at } = s.local;
			return state === 'active' ? { points, stylePoints, raw: { value, style }, at } : null;
		}
		const sent = sentReport(s);
		return sent && { ...sent, at: Date.parse(sent.at) };
	}

	/** Is the patrol already reported at the station: by this phone, else by somebody else? */
	earlier(patrolId: string, itemIds: string[]): EarlierReport | null {
		const sum = (by: EarlierReport['by'], name: string, reports: (ScoreValue & { at: number })[]): EarlierReport => ({
			by,
			name,
			points: reports.reduce((a, r) => a + r.points, 0),
			stylePoints: reports.reduce((a, r) => a + r.stylePoints, 0),
			at: Math.min(...reports.map((r) => r.at))
		});
		const own = itemIds.flatMap((id) => this.own(patrolId, id) ?? []);
		if (own.length) return sum('me', this.displayName, own);
		const others = itemIds.flatMap((id) => {
			const s = this.row(patrolId, id);
			if (s?.server?.state !== 'active') return [];
			// Withdrawn on this phone and not fetched since: what it knows from the server is its own report,
			// unless the score was somebody else's all along.
			if (s.local && isOwnScore(s.server)) return [];
			return { ...s.server, at: Date.parse(s.server.at) };
		});
		return others.length ? sum('other', others[0].by, others) : null;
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
	 * In a conflict: the score the server has for the station, when none of the reports shown says the
	 * same (HQ gave it, or the report it came from is withdrawn). `points` null: there is no score. `by`
	 * null: from more than one.
	 */
	scoreApart(c: OpenConflict, itemIds: string[]): { points: number | null; stylePoints: number; by: string | null } | null {
		const active = itemIds.flatMap((itemId) => {
			const s = this.row(c.patrolId, itemId)?.server;
			return s?.state === 'active' ? [{ ...s, itemId }] : [];
		});
		if (!active.length) return { points: null, stylePoints: 0, by: null };
		const says = (values: ReportedValue[]) => active.every((s) => values.some((v) => v.itemId === s.itemId && sameScore(v, s)));
		if (says(c.own.values) || c.others?.some((o) => says(o.values))) return null;
		return {
			points: active.reduce((a, s) => a + s.points, 0),
			stylePoints: active.reduce((a, s) => a + s.stylePoints, 0),
			by: active.every((s) => s.by === active[0].by) ? active[0].by : null
		};
	}

	/** HQ has decided a score here, so only HQ can decide what is reported about the patrol from now on. */
	hqDecides(patrolId: string, itemIds: string[]): boolean {
		return itemIds.some((id) => this.row(patrolId, id)?.server?.decidedBy === 'hq');
	}

	/** Something this phone has done about the patrol here waits to be sent. */
	waiting(patrolId: string, itemIds: string[]): boolean {
		return [...this.outboxById.values()].some((o) => o.state === 'pending' && concerns(o, patrolId, itemIds));
	}

	/** Open conflicts at stations other than the one shown, by station. */
	conflictsElsewhere(stationId: string | null): { stationId: string; patrolId: string; count: number }[] {
		const out = new Map<string, { stationId: string; patrolId: string; count: number }>();
		for (const c of this.conflicts) {
			if (!c.stationId || c.stationId === stationId) continue;
			const at = out.get(c.stationId) ?? { stationId: c.stationId, patrolId: c.patrolId, count: 0 };
			at.count++;
			out.set(c.stationId, at);
		}
		return [...out.values()];
	}

	/**
	 * What there is to show in the log for a patrol at a station: the result (null while incomplete or
	 * removed), the worst sync state, and the conflict this phone's report is in (`open`). `conflict` is
	 * the score the server answered with: all there is to show about a conflict when this phone's report
	 * is withdrawn, or the server is older. null when there is nothing to show.
	 */
	stationReport(patrolId: string, itemIds: string[]) {
		const parts = itemIds.map((itemId) => ({ s: this.row(patrolId, itemId), d: this.score(patrolId, itemId) }));
		if (!parts.some((x) => x.d)) return null;
		const result = this.stationResult(patrolId, itemIds);
		const voidPending = !result && parts.some((x) => x.d?.state === 'void' && x.d.sync === 'pending');
		const conflict = parts.find((x) => x.s?.conflict)?.s?.conflict ?? null;
		const problem = parts.find((x) => x.s?.problem)?.s?.problem ?? null;
		const open = this.conflictByKey.get(this.conflictKey(patrolId, itemIds[0])) ?? null;
		if (!result && !voidPending && !open && !conflict && !problem) return null;
		const sync: ReportSync =
			open || conflict ? 'conflict' : problem ? 'problem' : parts.reduce<ReportSync>((w, x) => (x.d ? worstSync(w, x.d.sync) : w), 'synced');
		/** This phone has something to change or take back. */
		const mine = parts.some((x) => (x.s?.local ? x.s.local.state === 'active' : x.s?.server?.mine));
		/** In quarantine: HQ decides whether it counts. */
		const review = parts.some((x) => x.d?.sync === 'review');
		return { result, sync, voidPending, open, conflict, problem, review, mine, at: Math.max(...parts.map((x) => x.d?.at ?? 0)) };
	}

	private conflictKey(patrolId: string, itemId: string) {
		return `${patrolId}|${this.stationOf.get(itemId) ?? ''}`;
	}

	/**
	 * The conflicts the pack lists, with this phone's own unsent changes: a withdrawal that waits to be
	 * sent ends it here at once. Then those the server has answered with but not listed (yet).
	 */
	private openConflicts(listed: PackConflict[], scores: LocalScore[], outbox: OutboxRow[]): Map<string, OpenConflict> {
		const out = new Map<string, OpenConflict>();
		for (const c of listed) {
			const itemIds = [...this.stationOf].filter(([, stationId]) => stationId === c.stationId).map(([id]) => id);
			const values: ReportedValue[] = [];
			let at = Infinity;
			let waiting = false;
			for (const itemId of itemIds) {
				const s = this.row(c.patrolId, itemId);
				const state = s?.local && this.outboxById.get(s.local.commandId)?.state;
				if (s?.local && (state === 'pending' || s.conflict)) {
					waiting ||= state === 'pending';
					if (s.local.state === 'void') continue;
					values.push({ itemId, points: s.local.points, stylePoints: s.local.stylePoints });
					at = Math.min(at, s.local.at);
				} else {
					const sent = c.own.values.find((v) => v.itemId === itemId);
					if (!sent) continue;
					values.push(sent);
					at = Math.min(at, Date.parse(s?.server?.own?.at ?? c.own.at));
				}
			}
			if (!values.length) continue;
			out.set(`${c.patrolId}|${c.stationId}`, {
				patrolId: c.patrolId,
				stationId: c.stationId,
				own: { at, values, waiting },
				others: c.others.map((o) => ({ ...o, at: Date.parse(o.at) })),
				comment: this.comment(
					c,
					outbox.filter((o) => concerns(o, c.patrolId, itemIds))
				),
				hqOnly: !!c.hqOnly || this.hqDecides(c.patrolId, itemIds)
			});
		}
		for (const s of scores) {
			const l = s.conflict && s.local;
			if (!l || l.state === 'void') continue;
			const key = this.conflictKey(s.patrolId, s.itemId);
			const known = out.get(key);
			if (known?.others) continue;
			const value = { itemId: s.itemId, points: l.points, stylePoints: l.stylePoints };
			if (known) {
				known.own.values.push(value);
				known.own.at = Math.min(known.own.at, l.at);
			} else
				out.set(key, {
					patrolId: s.patrolId,
					stationId: this.stationOf.get(s.itemId) ?? null,
					own: { at: l.at, values: [value], waiting: false },
					others: null,
					comment: null,
					hqOnly: this.hqDecides(
						s.patrolId,
						[...this.stationOf.keys()].filter((id) => this.stationOf.get(id) === this.stationOf.get(s.itemId))
					)
				});
		}
		return out;
	}

	/** The comment as last written here, else as the server has it. A withdrawal takes the comment with it. */
	private comment(c: PackConflict, commands: OutboxRow[]): Comment {
		let comment: Comment = { text: c.own.note ?? '', state: c.own.note ? 'saved' : 'none' };
		const refused = commands.findLast((o) => o.type === 'SetNote' && (o.state === 'rejected' || o.state === 'quarantined'));
		if (refused) comment = { text: (refused.payload.note as string | null) ?? '', state: 'refused' };
		for (const o of inOrder(commands.filter((x) => x.state === 'pending'))) {
			if (o.type === 'VoidScore') comment = { text: '', state: 'none' };
			else if (o.type === 'SetNote' || o.payload.note) comment = { text: (o.payload.note as string | null) ?? '', state: 'waiting' };
		}
		return comment;
	}

	/** This phone's sent report on the item is one of those that differ in an open conflict. */
	private differs(s: LocalScore): boolean {
		const c = this.conflictByKey.get(this.conflictKey(s.patrolId, s.itemId));
		const own = c?.own.values.find((v) => v.itemId === s.itemId);
		if (!c?.others || !own) return false;
		const others = c.others.flatMap((o) => o.values.filter((v) => v.itemId === s.itemId));
		return [...others, ...(s.server?.state === 'active' ? [s.server] : [])].some((v) => !sameScore(v, own));
	}

	/** As stored: what the server has, and what this phone has reported since. */
	row(patrolId: string, itemId: string): LocalScore | undefined {
		return this.scoreByKey.get(scoreKey(this.slug, patrolId, itemId));
	}
}
