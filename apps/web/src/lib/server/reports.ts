/**
 * Volunteers' reports, the scores that follow from them, and conflicts from first report to decision
 * (ADR-0008, ADR-0014). Phones, the conflict page, HQ's corrections and the dashboard all go through
 * here; nothing else writes `report`, `conflict` or `score_conflict`.
 *
 * - A phone changes and withdraws its own report only. It never changes another phone's.
 * - Until somebody decides, the first active report is the score. Reports that differ for the same
 *   item make one conflict per patrol and station.
 * - Once decided, volunteers can't change the score. What they do later opens a new conflict.
 * - HQ and the station's leads decide. What HQ has decided only HQ changes, and a conflict with any such
 *   item is HQ's as a whole. A lead's right is checked here, in the same transaction as the write.
 * - A decision is refused when what it was based on has changed since it was shown.
 * - A phone has one comment per patrol and station, for HQ and the station's leads. It is stored on one of its rows there, and
 *   changing it changes nothing else about the report.
 *
 * Every write locks the patrol row first, so everything about one patrol happens in order.
 */
import { createHash } from 'node:crypto';
import {
	conflictAlarmAt,
	evaluate,
	InvalidScoreError,
	isDecidedByHq,
	isItemOpen,
	leadsGoneAt,
	sameScore,
	standingReport,
	waitsForLead,
	type DecidedBy,
	type ScoreValue
} from '@scouttavling/domain';
import { and, asc, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import type { LeadConflict, LeadRefusal, OwnReport, PackConflict, ReportedValue } from '#lib/field/protocol.ts';
import { recordChange } from './changes.ts';
import { db, schema, type Queryable, type Tx } from './db/index.ts';
import type { ConflictIncoming } from './db/schema.ts';
import { loadStations } from './queries.ts';
import { clearScore, deciderOf, itemDef, lockPatrol, setScore, typedByLead, type Actor, type ItemRow, type ScoreRow } from './scores.ts';

type ReportRow = typeof schema.report.$inferSelect;
type RawScore = { value: number; style: number | null };

/** Open quarantined reports per phone before further ones are refused (HQ has to review them first). */
const MAX_OPEN_QUARANTINE = 200;

// ---------- one patrol at one station ----------

interface ItemRows {
	item: ItemRow;
	score: ScoreRow | undefined;
	/** In the order the server got them. */
	reports: ReportRow[];
}

const activeScore = (s: ScoreRow | undefined): ScoreValue | null => (s?.state === 'active' ? s : null);
const isOpen = (i: ItemRows) => isItemOpen({ score: activeScore(i.score), decision: i.score?.decision ?? null, reports: i.reports });
/** Whose word a score is; null while it follows the reports. `reported`: some phone has a report on it, also a withdrawn one. */
export function scoreDecidedBy(s: ScoreRow | undefined, reported: boolean): DecidedBy | null {
	const score = s ? { active: s.state === 'active', fromPhone: s.origin === 'device', decision: s.decision, decidedBy: s.decidedBy } : null;
	if (isDecidedByHq({ score, reported })) return 'hq';
	return s?.decision ? 'lead' : null;
}
/** Is the item HQ's? Then no station lead may change it. */
const decidedByHq = (i: ItemRows) => scoreDecidedBy(i.score, i.reports.length > 0) === 'hq';
/** Can only HQ decide a conflict here? Picking a report writes to every item, so one of HQ's is enough, open or not. */
const hqOnly = (items: ItemRows[]) => items.some(decidedByHq);
const activeOf = (i: ItemRows, deviceId: string) => i.reports.find((r) => r.deviceId === deviceId && r.state === 'active');

/** The rows one phone has here, one per item it has reported or withdrawn. */
const rowsOf = (items: ItemRows[], deviceId: string) => items.flatMap((i) => i.reports.filter((r) => r.deviceId === deviceId));
/** The phone's comment on its report. */
const noteIn = (rows: ReportRow[]) => rows.find((r) => r.note)?.note ?? null;
/** When the phone made its report: the items it has withdrawn count only when nothing else is left. */
function madeAt(rows: ReportRow[]): Date {
	const active = rows.filter((r) => r.state === 'active');
	return new Date(Math.min(...(active.length ? active : rows).map((r) => r.reportedAt.getTime())));
}

async function loadRows(q: Queryable, patrolIds: string[], stationIds: string[]): Promise<Map<string, ItemRows[]>> {
	const out = new Map<string, ItemRows[]>();
	if (!patrolIds.length || !stationIds.length) return out;
	const items = await q.select().from(schema.scoreItem).where(inArray(schema.scoreItem.stationId, stationIds)).orderBy(asc(schema.scoreItem.sort));
	const ids = items.map((i) => i.id);
	if (!ids.length) return out;
	const scores = await q
		.select()
		.from(schema.score)
		.where(and(inArray(schema.score.patrolId, patrolIds), inArray(schema.score.itemId, ids)));
	const reports = await q
		.select()
		.from(schema.report)
		.where(and(inArray(schema.report.patrolId, patrolIds), inArray(schema.report.itemId, ids)))
		.orderBy(asc(schema.report.receivedAt), asc(schema.report.id));
	const key = (r: { patrolId: string; itemId: string }) => `${r.patrolId}|${r.itemId}`;
	const scoreOf = new Map(scores.map((s) => [key(s), s]));
	const reportsOf = Map.groupBy(reports, key);
	for (const patrolId of patrolIds)
		for (const item of items) {
			const at = `${patrolId}|${item.stationId}`;
			const k = key({ patrolId, itemId: item.id });
			out.set(at, [...(out.get(at) ?? []), { item, score: scoreOf.get(k), reports: reportsOf.get(k) ?? [] }]);
		}
	return out;
}

class PatrolAtStation {
	private constructor(
		private tx: Tx,
		readonly competitionId: string,
		readonly patrolId: string,
		readonly stationId: string,
		/** Reports are kept as for others, but nobody decides anything until it is restored. */
		readonly patrolRemoved: boolean,
		public items: ItemRows[]
	) {}

	/** Locks the patrol; null when the patrol or the station is not in this competition. */
	static async lock(tx: Tx, competitionId: string, patrolId: string, stationId: string): Promise<PatrolAtStation | null> {
		await lockPatrol(tx, patrolId);
		const [owner] = await tx
			.select({ patrol: schema.patrolWithRemoved.competitionId, station: schema.station.competitionId, removedAt: schema.patrolWithRemoved.removedAt })
			.from(schema.station)
			.innerJoin(schema.patrolWithRemoved, eq(schema.patrolWithRemoved.id, patrolId))
			.where(eq(schema.station.id, stationId))
			.limit(1);
		if (owner?.patrol !== competitionId || owner.station !== competitionId) return null;
		const at = new PatrolAtStation(tx, competitionId, patrolId, stationId, owner.removedAt !== null, []);
		await at.reload();
		return at;
	}

	async reload() {
		this.items = (await loadRows(this.tx, [this.patrolId], [this.stationId])).get(`${this.patrolId}|${this.stationId}`) ?? [];
	}

	get(itemId: string) {
		return this.items.find((i) => i.item.id === itemId)!;
	}

	get openItems() {
		return this.items.filter(isOpen);
	}

	/**
	 * Sets the phone's comment, on one row only: the given item's, or its first active one. Leaves
	 * `rev` alone, so a decision somebody is about to make still goes through. False when nothing changed.
	 */
	async writeNote(deviceId: string, itemId: string, note: string | null): Promise<boolean> {
		const own = rowsOf(this.items, deviceId);
		if (noteIn(own) === note && own.filter((r) => r.note).length <= 1) return false;
		const target = own.find((r) => r.itemId === itemId) ?? own.find((r) => r.state === 'active') ?? own[0];
		for (const r of own) {
			const next = r === target ? note : null;
			if (r.note === next) continue;
			await this.tx.update(schema.report).set({ note: next }).where(eq(schema.report.id, r.id));
			r.note = next;
		}
		// The score holds a copy of its report's comment. No new version: a decision somebody is about to make stands.
		for (const i of this.items) {
			const r = i.reports.find((x) => x.deviceId === deviceId);
			if (!r || !i.score || i.score.origin !== 'device' || i.score.deviceId !== deviceId || i.score.note === r.note) continue;
			await this.tx.update(schema.score).set({ note: r.note }).where(eq(schema.score.id, i.score.id));
			i.score = { ...i.score, note: r.note };
		}
		return true;
	}

	private async openConflict(): Promise<string | undefined> {
		const [row] = await this.tx
			.select({ id: schema.conflict.id })
			.from(schema.conflict)
			.where(and(eq(schema.conflict.patrolId, this.patrolId), eq(schema.conflict.stationId, this.stationId), eq(schema.conflict.status, 'open')))
			.limit(1);
		return row?.id;
	}

	/** HQ's page and the station's leads show the comments of open conflicts. A kind of its own: other phones need not fetch it. */
	async noteChanged() {
		const id = await this.openConflict();
		if (id) await recordChange(this.tx, this.competitionId, 'comment', id);
	}

	target(i: ItemRows) {
		return { competitionId: this.competitionId, patrolId: this.patrolId, item: i.item };
	}

	/** Makes a report the score, as a decision or (null) because it is the one that stands. */
	async use(i: ItemRows, r: ReportRow, decision: 'report' | null, by: Actor) {
		i.score = await setScore(
			this.tx,
			this.target(i),
			i.score,
			{
				points: r.points,
				stylePoints: r.stylePoints,
				raw: r.raw,
				note: r.note,
				origin: 'device',
				deviceId: r.deviceId,
				userId: null,
				scoredAt: r.reportedAt,
				decision
			},
			by
		);
	}

	async clear(i: ItemRows, decision: 'report' | 'hand' | null, by: Actor) {
		if (i.score) i.score = await clearScore(this.tx, this.target(i), i.score, decision, by);
	}

	async markDecided(i: ItemRows, decision: 'report' | 'hand', by: Pick<Actor, 'lead'>) {
		if (i.score)
			[i.score] = await this.tx
				.update(schema.score)
				.set({ decision, decidedBy: deciderOf(decision, by) })
				.where(eq(schema.score.id, i.score.id))
				.returning();
	}

	/** HQ or a station lead typed this score. */
	async correct(i: ItemRows, value: ScoreValue & { raw: RawScore }, by: Actor) {
		i.score = await setScore(
			this.tx,
			this.target(i),
			i.score,
			{
				...value,
				origin: 'admin',
				deviceId: by.lead ? (by.deviceId ?? null) : null,
				userId: by.userId ?? null,
				scoredAt: i.score?.scoredAt ?? null,
				decision: 'hand'
			},
			by
		);
		await this.settle(i);
	}

	/** The decision just made took all reports for the item into account. */
	async settle(i: ItemRows) {
		if (!i.reports.some((r) => !r.settled)) return;
		await this.tx
			.update(schema.report)
			.set({ settled: true })
			.where(and(eq(schema.report.patrolId, this.patrolId), eq(schema.report.itemId, i.item.id)));
		for (const r of i.reports) r.settled = true;
	}

	/**
	 * After any change: undecided scores follow the first active report, and the conflict is opened or
	 * closed. `touched`: items the phones must fetch again even when the score itself is the same.
	 */
	async conclude(by: Actor, touched: ItemRows[] = []) {
		for (const i of this.items) {
			if (i.score?.decision || !i.reports.length) continue;
			const first = standingReport(i.reports);
			if (!first) {
				if (activeScore(i.score)) await this.clear(i, null, by);
			} else if (!sameScore(activeScore(i.score), first) || i.score?.deviceId !== first.deviceId) {
				// Taking over after a withdrawal: the score is this phone's, not the one's that withdrew.
				const author: Actor = first.deviceId === by.deviceId ? by : { origin: 'device', deviceId: first.deviceId, at: first.reportedAt };
				await this.use(i, first, null, author);
			}
		}
		const before = await this.openConflict();
		const open = this.openItems.length > 0;
		let id = before;
		if (open && !before) {
			[{ id }] = await this.tx
				.insert(schema.conflict)
				.values({ competitionId: this.competitionId, patrolId: this.patrolId, stationId: this.stationId })
				.returning({ id: schema.conflict.id });
		} else if (!open && before) {
			await this.tx
				.update(schema.conflict)
				.set({ status: 'resolved', resolvedAt: new Date(), resolvedBy: by.userId ?? null, resolvedByDevice: by.lead ? by.deviceId : null })
				.where(eq(schema.conflict.id, before));
		}
		// With its id: the phones at the station fetch the conflict again, also when no score changed.
		if (id) await recordChange(this.tx, this.competitionId, 'conflict', id);
		// A phone shows its report as a conflict until it hears that the conflict is over.
		for (const i of !open && before ? this.items : touched) if (i.score) await recordChange(this.tx, this.competitionId, 'score', i.score.id);
	}
}

/** Fingerprint of what a decision is based on. */
const seenOf = (items: ItemRows[]) =>
	createHash('sha256')
		.update(
			JSON.stringify(
				items.map(({ item, score, reports }) => [
					item.id,
					score?.version ?? 0,
					score?.state,
					score?.decision,
					score?.decidedBy,
					reports.map((r) => [r.id, r.rev]).sort()
				])
			)
		)
		.digest('base64url')
		.slice(0, 22);

async function stationOfItem(tx: Tx, itemId: string): Promise<string | null> {
	const [row] = await tx.select({ stationId: schema.scoreItem.stationId }).from(schema.scoreItem).where(eq(schema.scoreItem.id, itemId)).limit(1);
	return row?.stationId ?? null;
}

async function evaluateFor(
	tx: Tx,
	competitionId: string,
	item: ItemRow,
	raw: RawScore
): Promise<{ ok: true; value: ScoreValue } | { ok: false; reason: string }> {
	const [comp] = await tx.select().from(schema.competition).where(eq(schema.competition.id, competitionId)).limit(1);
	try {
		return { ok: true, value: evaluate(itemDef(item, comp), raw) };
	} catch (e) {
		if (e instanceof InvalidScoreError) return { ok: false, reason: e.message };
		throw e;
	}
}

// ---------- from phones ----------

export interface FromPhone {
	competitionId: string;
	patrolId: string;
	itemId: string;
	deviceId: string;
	commandId?: string | null;
	/** The phone's clock, capped at now. */
	at?: Date | null;
}

export type ReportResult =
	| { result: 'accepted' | 'duplicate'; version: number }
	/** The report is kept, but another score stands until somebody has decided. */
	| { result: 'conflict'; server: { points: number; stylePoints: number; version: number; state: string } }
	| { result: 'rejected'; reason: string };

const conflictWith = (s: ScoreRow): ReportResult => ({
	result: 'conflict',
	server: { points: s.points, stylePoints: s.stylePoints, version: s.version, state: s.state }
});

/** A phone reports a score, or changes the one it reported. Uses `q` when given (as a savepoint). */
export async function submitReport(w: FromPhone & { raw: RawScore; note?: string | null }, q: Queryable = db): Promise<ReportResult> {
	return q.transaction(async (tx) => {
		const stationId = await stationOfItem(tx, w.itemId);
		const at = stationId && (await PatrolAtStation.lock(tx, w.competitionId, w.patrolId, stationId));
		if (!at) return { result: 'rejected', reason: 'Okänd kontroll' };
		const i = at.get(w.itemId);
		const evaluated = await evaluateFor(tx, w.competitionId, i.item, w.raw);
		if (!evaluated.ok) return { result: 'rejected', reason: evaluated.reason };
		const { points, stylePoints } = evaluated.value;
		const versionBefore = i.score?.version ?? 0;

		// A score with no report behind it (imported, or its phone is gone) is HQ's word.
		if (activeScore(i.score) && !i.score?.decision && !i.reports.length) await at.markDecided(i, 'hand', {});

		const note = w.note?.trim() || null;
		// Everything here was withdrawn, so this is a new report: the comment was about the old one.
		if (!rowsOf(at.items, w.deviceId).some((r) => r.state === 'active')) await at.writeNote(w.deviceId, w.itemId, null);

		const own = i.reports.find((r) => r.deviceId === w.deviceId);
		if (own?.state !== 'active' || !sameScore(own, evaluated.value)) {
			const values = { points, stylePoints, raw: w.raw, settled: false };
			// Reported again after withdrawing: a new visit, and last in line.
			const anew = {
				state: 'active' as const,
				reportedAt: w.at ?? new Date(),
				receivedAt: sql`clock_timestamp()`,
				withdrawnAt: null,
				scoreKept: false
			};
			if (own)
				await tx
					.update(schema.report)
					.set({ ...values, rev: own.rev + 1, ...(own.state === 'withdrawn' ? anew : {}) })
					.where(eq(schema.report.id, own.id));
			else
				await tx
					.insert(schema.report)
					.values({ competitionId: w.competitionId, patrolId: w.patrolId, itemId: w.itemId, deviceId: w.deviceId, ...values, ...anew });
			await at.reload();
			if (note) await at.writeNote(w.deviceId, w.itemId, note);
			await at.conclude({ ...w, origin: 'device' }, [at.get(w.itemId)]);
		} else {
			if (note && (await at.writeNote(w.deviceId, w.itemId, note))) await at.noteChanged();
			// Somebody has already decided against this very report. The phone marks it as a conflict because of the
			// answer, and only fetching the score again tells it that there is none.
			if (!isOpen(i) && !sameScore(activeScore(i.score), evaluated.value)) await recordChange(tx, w.competitionId, 'score', i.score!.id);
		}
		const s = at.get(w.itemId).score!;
		if (!sameScore(activeScore(s), evaluated.value)) return conflictWith(s);
		return { result: s.version === versionBefore ? 'duplicate' : 'accepted', version: s.version };
	});
}

/** A phone takes back its own report: undo, "Ta bort" and "Ta tillbaka min rapport". */
export async function withdrawReport(w: FromPhone, q: Queryable = db): Promise<ReportResult> {
	return q.transaction(async (tx) => {
		const stationId = await stationOfItem(tx, w.itemId);
		const at = stationId && (await PatrolAtStation.lock(tx, w.competitionId, w.patrolId, stationId));
		if (!at) return { result: 'rejected', reason: 'Okänd kontroll' };
		const before = at.get(w.itemId);
		const own = before.reports.find((r) => r.deviceId === w.deviceId);
		if (own?.state !== 'active') {
			if (own || !activeScore(before.score)) return { result: 'duplicate', version: before.score?.version ?? 0 };
			return { result: 'rejected', reason: 'Bara den som rapporterade poängen kan ta bort den' };
		}
		await tx
			.update(schema.report)
			.set({ state: 'withdrawn', withdrawnAt: new Date(), settled: false, rev: own.rev + 1 })
			.where(eq(schema.report.id, own.id));
		await at.reload();
		const i = at.get(w.itemId);
		await at.conclude({ ...w, origin: 'device', reason: 'Ångrad på kontrollen' }, [i]);
		const s = i.score!;
		if (s.state === 'active') await tx.update(schema.report).set({ scoreKept: true }).where(eq(schema.report.id, own.id));
		return s.decision && isOpen(i) ? conflictWith(s) : { result: 'accepted', version: s.version };
	});
}

/**
 * A phone writes, changes or (null) clears the comment on its own report. It is saved also when the
 * conflict is over, and changes neither the score nor what a decision is based on.
 */
export async function setNote(w: FromPhone & { note: string | null }, q: Queryable = db): Promise<ReportResult> {
	return q.transaction(async (tx) => {
		const stationId = await stationOfItem(tx, w.itemId);
		const at = stationId && (await PatrolAtStation.lock(tx, w.competitionId, w.patrolId, stationId));
		if (!at) return { result: 'rejected', reason: 'Okänd kontroll' };
		if (!rowsOf(at.items, w.deviceId).length) return { result: 'rejected', reason: 'Det finns ingen rapport att kommentera' };
		const changed = await at.writeNote(w.deviceId, w.itemId, w.note?.trim() || null);
		if (changed) await at.noteChanged();
		return { result: changed ? 'accepted' : 'duplicate', version: at.get(w.itemId).score?.version ?? 0 };
	});
}

/** A report from a phone without permission waits for HQ. False when the phone has too many waiting. */
export async function parkReport(
	w: { competitionId: string; patrolId: string; itemId: string; commandId: string; incoming: ConflictIncoming & { deviceId: string } },
	q: Queryable = db
): Promise<boolean> {
	const [{ open }] = await q
		.select({ open: sql<number>`count(*)::int` })
		.from(schema.scoreConflict)
		.where(
			and(
				eq(schema.scoreConflict.competitionId, w.competitionId),
				eq(schema.scoreConflict.kind, 'quarantine'),
				eq(schema.scoreConflict.status, 'open'),
				sql`${schema.scoreConflict.incoming}->>'deviceId' = ${w.incoming.deviceId}`
			)
		);
	if (open >= MAX_OPEN_QUARANTINE) return false;
	await q.transaction(async (tx) => {
		await tx.insert(schema.scoreConflict).values({ ...w, kind: 'quarantine', existing: {} });
		await recordChange(tx, w.competitionId, 'conflict', null);
	});
	return true;
}

export interface PhoneReportsInPack {
	/** The phone's active reports. Keys: `patrolId|itemId`, as in `contested`. */
	mine: Map<string, OwnReport>;
	/** Items it has reported (or withdrawn) that are in an open conflict. */
	contested: Set<string>;
	/** Open conflicts where one of its active reports is on an item that needs a decision. */
	conflicts: PackConflict[];
}

/** For a volunteer's pack: its own reports, and the conflicts they are in. Others' reports only there, without comments. */
export async function reportsOfPhone(deviceId: string, stationIds: string[]): Promise<PhoneReportsInPack> {
	const own = await db
		.select()
		.from(schema.report)
		.where(and(eq(schema.report.deviceId, deviceId), schema.ofPresentPatrol(schema.report)));
	const key = (r: { patrolId: string; itemId: string }) => `${r.patrolId}|${r.itemId}`;
	const contested = new Set<string>();
	const conflicts: PackConflict[] = [];
	if (own.length && stationIds.length) {
		const open = await db
			.select({ competitionId: schema.conflict.competitionId, patrolId: schema.conflict.patrolId, stationId: schema.conflict.stationId })
			.from(schema.conflict)
			.where(and(inArray(schema.conflict.stationId, stationIds), eq(schema.conflict.status, 'open'), schema.ofPresentPatrol(schema.conflict)))
			.orderBy(asc(schema.conflict.createdAt));
		const rows = await loadRows(db, [...new Set(open.map((c) => c.patrolId))], stationIds);
		const name = open.length ? await namesOf(open[0].competitionId, []) : null;
		const reported = new Set(own.map(key));
		for (const { patrolId, stationId } of open) {
			const items = rows.get(`${patrolId}|${stationId}`) ?? [];
			const openItems = items.filter(isOpen);
			for (const { item } of openItems) {
				const k = key({ patrolId, itemId: item.id });
				if (reported.has(k)) contested.add(k);
			}
			if (!openItems.some((i) => activeOf(i, deviceId))) continue;
			const valuesOf = (phone: string): ReportedValue[] =>
				items.flatMap((i) => {
					const r = activeOf(i, phone);
					return r ? [{ itemId: i.item.id, points: r.points, stylePoints: r.stylePoints }] : [];
				});
			const involved = new Set(openItems.flatMap((i) => i.reports.filter((r) => r.state === 'active').map((r) => r.deviceId)));
			involved.delete(deviceId);
			const mine = rowsOf(items, deviceId);
			conflicts.push({
				patrolId,
				stationId,
				...(hqOnly(items) ? { hqOnly: true as const } : {}),
				own: { at: madeAt(mine).toISOString(), note: noteIn(mine), values: valuesOf(deviceId) },
				others: [...involved]
					.map((phone) => ({ by: name?.(phone) ?? 'Funktionär', at: madeAt(rowsOf(items, phone)).toISOString(), values: valuesOf(phone) }))
					.sort((a, b) => a.at.localeCompare(b.at))
			});
		}
	}
	const mine = new Map(
		own
			.filter((r) => r.state === 'active')
			.map((r) => [key(r), { points: r.points, stylePoints: r.stylePoints, raw: r.raw, at: r.reportedAt.toISOString() }] as const)
	);
	return { mine, contested, conflicts };
}

// ---------- decisions by HQ and station leads ----------

/** Who decides. A lead is only a phone that says so: its right is checked at the write. */
export type Decider =
	| { kind: 'hq'; userId: string }
	/** `stationIds`: the stations in the phone's grant. `commandId`: its request, for the history. */
	| { kind: 'lead'; deviceId: string; stationIds?: string[]; commandId?: string };

const actorFor = (by: Decider, reason: { hq: string | null | undefined; lead: string }): Actor =>
	by.kind === 'hq'
		? { origin: 'admin', userId: by.userId, reason: reason.hq }
		: { origin: 'device', lead: true, deviceId: by.deviceId, commandId: by.commandId, reason: reason.lead };

/** What a lead's writes say in the score's history: the row has no other mark of the role. */
const LEAD_REASONS = {
	decided: 'Konflikt avgjord av kontrollansvarig',
	corrected: 'Rättad av kontrollansvarig',
	removed: 'Borttagen av kontrollansvarig'
};
export type LeadDeed = keyof typeof LEAD_REASONS;

/** What somebody did as station lead in this revision; null when it is HQ's or a volunteer's own. Phones can't choose the reason. */
export function leadDeed(r: { origin: string; reason: string | null }): LeadDeed | null {
	if (r.origin !== 'device') return null;
	return (Object.keys(LEAD_REASONS) as LeadDeed[]).find((k) => LEAD_REASONS[k] === r.reason) ?? null;
}

export const NOT_LEAD = 'Du är inte kontrollansvarig.';
const HQ_DECIDED_SCORE = 'Ledningen har bestämt poängen, så bara de kan ändra den.';
const HQ_DECIDES_CONFLICT = 'Bara ledningen kan avgöra den här konflikten, för de har redan bestämt poäng här.';

/**
 * May this phone decide at the station, right now? Call with the patrol locked; the phone and its invite
 * stay locked until the write is done, so losing the role comes either before the decision or after it.
 */
async function refuseLead(tx: Tx, competitionId: string, stationId: string, by: Extract<Decider, { kind: 'lead' }>): Promise<LeadRefusal | null> {
	const [row] = await tx
		.select({ device: schema.device, inviteRevokedAt: schema.invite.revokedAt })
		.from(schema.device)
		.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
		.where(and(eq(schema.device.id, by.deviceId), eq(schema.device.competitionId, competitionId)))
		.for('share')
		.limit(1);
	if (!row || row.device.revokedAt || row.inviteRevokedAt) return { code: 'not_lead', message: 'Telefonen är frånkopplad.' };
	const { device } = row;
	if (device.role !== 'station_volunteer' || !device.isLead) return { code: 'not_lead', message: NOT_LEAD };
	if (!device.stationIds.includes(stationId) || (by.stationIds && !by.stationIds.includes(stationId)))
		return { code: 'not_lead', message: 'Du är inte kontrollansvarig på den här kontrollen.' };
	const [comp] = await tx
		.select({ status: schema.competition.status, suspendedAt: schema.competition.suspendedAt })
		.from(schema.competition)
		.where(eq(schema.competition.id, competitionId));
	if (comp.status === 'closed') return { code: 'invalid', message: 'Tävlingen är avslutad.' };
	if (comp.suspendedAt) return { code: 'invalid', message: 'Tävlingen är tillfälligt avstängd.' };
	return null;
}

export type CorrectResult =
	| { result: 'accepted' | 'duplicate'; version: number }
	/** The score changed after the page showed it. `conflict`: the conflict there is not as it was shown, or it is over. */
	| { result: 'stale'; conflict?: 'open' | 'over' }
	| { result: 'rejected'; code: LeadRefusal['code']; reason: string };

/**
 * HQ or a station lead types a score, or a lead removes it (`raw` null). It is final, and decides an
 * open conflict about that item. Uses `q` when given (as a savepoint).
 */
export async function correctScore(
	w: {
		competitionId: string;
		patrolId: string;
		itemId: string;
		raw: RawScore | null;
		/** The version the page showed; null = no score. */
		baseVersion: number | null;
		/** For a lead: `seen` of the open conflict that was shown with the score; null or absent = none was. */
		seen?: string | null;
		by: Decider;
		/** HQ's own words. */
		reason?: string | null;
	},
	q: Queryable = db
): Promise<CorrectResult> {
	const rejected = (code: LeadRefusal['code'], reason: string): CorrectResult => ({ result: 'rejected', code, reason });
	return q.transaction(async (tx) => {
		const stationId = await stationOfItem(tx, w.itemId);
		const at = stationId && (await PatrolAtStation.lock(tx, w.competitionId, w.patrolId, stationId));
		if (!at) return rejected('invalid', 'Okänd kontroll');
		if (at.patrolRemoved) return rejected('gone', PATROL_REMOVED);
		const i = at.get(w.itemId);
		if (w.by.kind === 'lead') {
			const no = await refuseLead(tx, w.competitionId, stationId, w.by);
			if (no) return rejected(no.code, no.message);
			if (decidedByHq(i)) return rejected('hq', HQ_DECIDED_SCORE);
			if (isOpen(i) && hqOnly(at.items)) return rejected('hq', HQ_DECIDES_CONFLICT);
			if (!i.score && !i.reports.length) return rejected('invalid', 'Det finns ingen poäng att rätta. Rapportera som vanligt.');
			// A correction closes the conflict about the score, so the lead must have seen every report in it. And
			// if the one shown is over, somebody has decided it, perhaps without changing the score's version.
			if ((isOpen(i) || w.seen) && seenOf(at.items) !== w.seen) return { result: 'stale', conflict: isOpen(i) ? 'open' : 'over' };
		}
		const evaluated = w.raw && (await evaluateFor(tx, w.competitionId, i.item, w.raw));
		if (evaluated && !evaluated.ok) return rejected('invalid', evaluated.reason);
		// HQ saving the points a lead decided makes them HQ's.
		const takesOver = w.by.kind === 'hq' && i.score?.decidedBy === 'lead';
		if (sameScore(activeScore(i.score), evaluated?.value ?? null) && !isOpen(i) && !takesOver) return { result: 'duplicate', version: i.score?.version ?? 0 };
		if ((i.score?.version ?? null) !== w.baseVersion && !(i.score?.state === 'void' && w.baseVersion === null)) return { result: 'stale' };
		const by = actorFor(w.by, { hq: w.reason, lead: w.raw ? LEAD_REASONS.corrected : LEAD_REASONS.removed });
		if (evaluated) await at.correct(i, { ...evaluated.value, raw: w.raw! }, by);
		else {
			await at.clear(i, 'hand', by);
			await at.settle(i);
		}
		await at.conclude(by);
		return { result: 'accepted', version: i.score?.version ?? 0 };
	});
}

export type Choice =
	/** This phone's report counts, for the whole station. `rest`: scores for items it did not report. */
	| { use: 'report'; deviceId: string; rest?: 'keep' | 'drop' }
	/** Only when somebody has decided before: the score stays, or goes. */
	| { use: 'current' | 'none' };

export type DecideResult = { ok: true; message: string } | ({ ok: false; status: 400 | 403 | 404 | 409 } & LeadRefusal);
const STATUS = { invalid: 400, not_lead: 403, hq: 403, gone: 404, changed: 409 } as const;
const refused = (code: LeadRefusal['code'], message: string): DecideResult => ({ ok: false, status: STATUS[code], code, message });
const PATROL_REMOVED = 'Patrullen är borttagen.';
const GONE = 'Konflikten är redan löst';
const CHANGED = 'Konflikten har ändrats. Titta igen innan du bestämmer.';

/** Items the phone did not report, that have or could have a score from somebody else. */
const missingFrom = (items: ItemRows[], deviceId: string) => items.filter((i) => activeScore(i.score) && !activeOf(i, deviceId) && !isKept(i));
/** Somebody has typed this score and nothing has come in since: no choice of report changes it. */
const isKept = (i: ItemRows) => i.score?.decision === 'hand' && !isOpen(i);

/** HQ or a station lead decides a conflict as a whole. `seen`: from the view the choice was made on. Uses `q` when given (as a savepoint). */
export async function decideConflict(
	competitionId: string,
	id: string,
	choice: Choice,
	seen: string,
	decider: Decider,
	q: Queryable = db
): Promise<DecideResult> {
	return q.transaction(async (tx) => {
		const [c] = await tx
			.select()
			.from(schema.conflict)
			.where(and(eq(schema.conflict.id, id), eq(schema.conflict.competitionId, competitionId)))
			.limit(1);
		if (!c) return refused('gone', GONE);
		const at = await PatrolAtStation.lock(tx, competitionId, c.patrolId, c.stationId);
		if (decider.kind === 'lead') {
			const no = await refuseLead(tx, competitionId, c.stationId, decider);
			if (no) return refused(no.code, no.message);
		}
		// Read again now that the patrol is locked: somebody else may just have decided.
		const [now] = await tx.select({ status: schema.conflict.status }).from(schema.conflict).where(eq(schema.conflict.id, id));
		if (!at || at.patrolRemoved || now.status !== 'open') return refused('gone', GONE);
		if (decider.kind === 'lead' && hqOnly(at.items)) return refused('hq', HQ_DECIDES_CONFLICT);
		if (seenOf(at.items) !== seen) return refused('changed', CHANGED);
		const by = actorFor(decider, { hq: 'Konflikt avgjord', lead: LEAD_REASONS.decided });

		// HQ decides for the whole station, so what a lead has decided there is HQ's from now on too, also a
		// score that a lead left out.
		const takeOverSettled = async () => {
			if (decider.kind !== 'hq') return;
			for (const i of at.items) if (i.score?.decision && i.score.decidedBy === 'lead' && !isOpen(i)) await at.markDecided(i, i.score.decision, by);
		};
		if (choice.use === 'report') {
			const { deviceId, rest } = choice;
			if (!at.items.some((i) => activeOf(i, deviceId))) return refused('invalid', 'Rapporten finns inte längre');
			const missing = missingFrom(at.items, deviceId);
			if (missing.length && !rest) return refused('invalid', `Välj om poängen för ${missing.map((i) => i.item.name).join(', ')} ska behållas.`);
			await takeOverSettled();
			for (const i of at.items) {
				if (isKept(i)) continue;
				const r = activeOf(i, deviceId);
				if (r) await at.use(i, r, 'report', by);
				else if (activeScore(i.score)) {
					if (rest === 'keep') await at.markDecided(i, 'report', by);
					else await at.clear(i, 'report', by);
				}
				await at.settle(i);
			}
		} else {
			if (!at.openItems.some((i) => i.score?.decision)) return refused('invalid', 'Välj en av rapporterna');
			await takeOverSettled();
			for (const i of at.openItems) {
				if (choice.use === 'none') await at.clear(i, 'hand', by);
				else await at.markDecided(i, 'hand', by);
				await at.settle(i);
			}
		}
		await at.conclude(by);
		return { ok: true, message: choice.use === 'report' ? 'Rapporten används.' : choice.use === 'none' ? 'Poängen är borttagen.' : 'Poängen behölls.' };
	});
}

/** HQ uses or discards a parked report (quarantine). Using it is a decision by HQ. */
export async function decideParked(competitionId: string, id: string, choice: 'use' | 'discard', seen: string, userId: string): Promise<DecideResult> {
	return db.transaction(async (tx) => {
		const own = and(eq(schema.scoreConflict.id, id), eq(schema.scoreConflict.competitionId, competitionId));
		const [parked] = await tx.select().from(schema.scoreConflict).where(own).limit(1);
		const stationId = parked && (await stationOfItem(tx, parked.itemId));
		const at = stationId && (await PatrolAtStation.lock(tx, competitionId, parked.patrolId, stationId));
		const [now] = await tx.select({ status: schema.scoreConflict.status }).from(schema.scoreConflict).where(own);
		if (!at || at.patrolRemoved || now.status !== 'open') return refused('gone', GONE);
		let message = 'Rapporten används inte.';
		if (choice === 'use') {
			const i = at.get(parked.itemId);
			if (seenOf([i]) !== seen) return refused('changed', CHANGED);
			const by: Actor = { origin: 'admin', userId, reason: 'Granskad rapport används' };
			const { type, raw, points, stylePoints, deviceId } = parked.incoming;
			if (type === 'VoidScore') {
				// The phone's undo: only its own report goes, and another phone's report may take over.
				const mine = deviceId ? activeOf(i, deviceId) : undefined;
				if (mine && !i.score?.decision) {
					await tx
						.update(schema.report)
						.set({ state: 'withdrawn', withdrawnAt: new Date(), rev: mine.rev + 1 })
						.where(eq(schema.report.id, mine.id));
					await at.reload();
				} else {
					await at.clear(i, 'hand', by);
					await at.settle(i);
				}
				message = 'Rapporten är borttagen, som funktionären ville.';
			} else {
				const value = raw ?? { value: points ?? 0, style: stylePoints ?? null };
				const evaluated = await evaluateFor(tx, competitionId, i.item, value);
				if (!evaluated.ok) return refused('invalid', `Kunde inte spara: ${evaluated.reason}`);
				await at.correct(i, { ...evaluated.value, raw: value }, by);
				message = 'Den nya poängen används.';
			}
			await at.conclude(by);
		}
		await tx.update(schema.scoreConflict).set({ status: 'resolved' }).where(own);
		await recordChange(tx, competitionId, 'conflict', id);
		return { ok: true, message };
	});
}

// ---------- what HQ and station leads see ----------

type ConflictRow = typeof schema.conflict.$inferSelect;

/** Open conflicts, oldest first, with the rows of every item at the station. */
async function openConflicts(competitionId: string, stationIds?: string[]): Promise<{ c: ConflictRow; items: ItemRows[] }[]> {
	if (stationIds && !stationIds.length) return [];
	const open = await db
		.select()
		.from(schema.conflict)
		.where(
			and(
				eq(schema.conflict.competitionId, competitionId),
				eq(schema.conflict.status, 'open'),
				stationIds && inArray(schema.conflict.stationId, stationIds),
				schema.ofPresentPatrol(schema.conflict)
			)
		)
		.orderBy(asc(schema.conflict.createdAt));
	const rows = await loadRows(db, [...new Set(open.map((c) => c.patrolId))], [...new Set(open.map((c) => c.stationId))]);
	return open.map((c) => ({ c, items: rows.get(`${c.patrolId}|${c.stationId}`) ?? [] }));
}

/** Per station: when each joined lead's phone was last in contact. */
async function leadsSeen(competitionId: string): Promise<Map<string, Date[]>> {
	const leads = await db
		.select({ stationIds: schema.device.stationIds, seen: schema.device.lastSeenAt })
		.from(schema.device)
		.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
		.where(
			and(
				eq(schema.device.competitionId, competitionId),
				eq(schema.device.isLead, true),
				eq(schema.device.role, 'station_volunteer'),
				isNotNull(schema.device.lastSeenAt),
				isNull(schema.device.revokedAt),
				isNull(schema.invite.revokedAt)
			)
		);
	const out = new Map<string, Date[]>();
	for (const { stationIds, seen } of leads) for (const id of stationIds) out.set(id, [...(out.get(id) ?? []), seen!]);
	return out;
}

export interface OpenDecisions {
	/** What HQ is alarmed about now, newest first: conflicts whose time has come, and everything parked. */
	due: { id: string; createdAt: Date }[];
	/** Open conflicts that still wait for a station lead. */
	waiting: number;
	/** When the next conflict becomes due if nothing else happens; null when none will. */
	nextCheckAt: Date | null;
}

const earliest = (times: Date[]) => times.reduce<Date | null>((a, b) => (a && a <= b ? a : b), null);

/** What waits for a decision (for the alarm). */
export async function openDecisions(competitionId: string, now = new Date()): Promise<OpenDecisions> {
	const [open, leads, parked] = await Promise.all([
		openConflicts(competitionId),
		leadsSeen(competitionId),
		db
			.select({ id: schema.scoreConflict.id, createdAt: schema.scoreConflict.createdAt })
			.from(schema.scoreConflict)
			.where(and(eq(schema.scoreConflict.competitionId, competitionId), eq(schema.scoreConflict.status, 'open'), schema.ofPresentPatrol(schema.scoreConflict)))
	]);
	const conflicts = open.map(({ c, items }) => ({
		id: c.id,
		createdAt: c.createdAt,
		alarmAt: conflictAlarmAt({ openedAt: c.createdAt, hqOnly: hqOnly(items), leadsSeenAt: leads.get(c.stationId) ?? [] })
	}));
	return {
		due: [...conflicts.filter((c) => c.alarmAt <= now).map(({ id, createdAt }) => ({ id, createdAt })), ...parked].sort(
			(a, b) => b.createdAt.getTime() - a.createdAt.getTime()
		),
		waiting: conflicts.filter((c) => c.alarmAt > now).length,
		nextCheckAt: earliest(conflicts.map((c) => c.alarmAt).filter((t) => t > now))
	};
}

export interface ReportView {
	deviceId: string;
	name: string;
	/** On the phone, when the patrol was reported. */
	reportedAt: Date;
	withdrawn: boolean;
	/** One per item, in the conflict's order; null = not reported. */
	values: (ScoreValue | null)[];
	/** The volunteer's comment. */
	note: string | null;
	/** Per item: the score comes from this report. */
	counts: boolean[];
	/** Every score here comes from this report. */
	countsNow: boolean;
	/** Items with a score that this report says nothing about: whoever decides must say what happens to them. */
	missing: string[];
	missingItemIds: string[];
	/** Some of its scores are the same as another report's. */
	partlyAgrees: boolean;
}

export interface ConflictView {
	id: string;
	createdAt: Date;
	patrolId: string;
	stationId: string;
	/** `apart`: the score comes from none of the reports shown. `byHq`: HQ gave it. `decidedBy`: null when nobody has decided. */
	items: { itemId: string; name: string; open: boolean; score: ScoreValue | null; apart: boolean; byHq: boolean; decidedBy: DecidedBy | null }[];
	reports: ReportView[];
	/** Somebody has decided before: the score can also be kept or removed. */
	decidedBefore: boolean;
	/** Only HQ can decide it. */
	hqOnly: boolean;
	seen: string;
}

/** As HQ sees it. */
export interface HqConflictView extends ConflictView {
	/** The station has a lead who can decide it: "Väntar på kontrollansvarig". */
	waitsForLead: boolean;
	/** When the alarm comes, or came. */
	alarmAt: Date;
	/** When `waitsForLead` or the alarm changes by itself; null when neither will. */
	checkAt: Date | null;
}

export interface ParkedView {
	id: string;
	createdAt: Date;
	patrolId: string;
	itemId: string;
	quarantined: boolean;
	reason: string | null;
	current: (ScoreValue & { by: string | null }) | null;
	/** Null: the phone wanted its report removed. */
	incoming: ScoreValue | null;
	by: string | null;
	seen: string;
}

async function namesOf(competitionId: string, userIds: (string | null | undefined)[]) {
	const ids = [...new Set(userIds.filter((x): x is string => !!x))];
	const [devices, users] = await Promise.all([
		db.select({ id: schema.device.id, name: schema.device.displayName }).from(schema.device).where(eq(schema.device.competitionId, competitionId)),
		ids.length ? db.select({ id: schema.appUser.id, name: schema.appUser.name }).from(schema.appUser).where(inArray(schema.appUser.id, ids)) : []
	]);
	const names = new Map([...devices, ...users].map((x) => [x.id, x.name]));
	return (deviceId?: string | null, userId?: string | null) => (deviceId && names.get(deviceId)) || (userId && names.get(userId)) || null;
}

/** Does the score that counts now come from this report? Not when it was typed, or the report is withdrawn. */
const isScoreFrom = (i: ItemRows, r: ReportRow | undefined) =>
	!!r && r.state === 'active' && i.score?.origin === 'device' && i.score.deviceId === r.deviceId && sameScore(activeScore(i.score), r);

function viewOf(c: ConflictRow, all: ItemRows[], name: Awaited<ReturnType<typeof namesOf>>): ConflictView {
	const items = all.filter((i) => i.reports.length || activeScore(i.score));
	const phones = [...new Set(items.flatMap((i) => i.reports).map((r) => r.deviceId))];
	const reports = phones.map((deviceId): ReportView => {
		const missing = missingFrom(all, deviceId);
		const mine = items.map((i) => i.reports.find((r) => r.deviceId === deviceId));
		const present = mine.filter((r) => !!r);
		const counts = items.map((i, n) => isScoreFrom(i, mine[n]));
		return {
			deviceId,
			name: name(deviceId) ?? 'Okänd enhet',
			reportedAt: madeAt(present),
			withdrawn: present.every((r) => r.state === 'withdrawn'),
			values: mine.map((r) => (r ? { points: r.points, stylePoints: r.stylePoints } : null)),
			note: noteIn(present),
			counts,
			countsNow: counts.includes(true) && items.every((i, n) => counts[n] || !activeScore(i.score)),
			missing: missing.map((i) => i.item.name),
			missingItemIds: missing.map((i) => i.item.id),
			partlyAgrees: items.some((i, n) => mine[n]?.state === 'active' && i.reports.some((r) => r !== mine[n] && r.state === 'active' && sameScore(r, mine[n]!)))
		};
	});
	return {
		id: c.id,
		createdAt: c.createdAt,
		patrolId: c.patrolId,
		stationId: c.stationId,
		items: items.map((i) => ({
			itemId: i.item.id,
			name: i.item.name,
			open: isOpen(i),
			score: activeScore(i.score),
			apart: !!activeScore(i.score) && !i.reports.some((r) => isScoreFrom(i, r)),
			byHq: !!i.score && !!activeScore(i.score) && i.score.origin !== 'device' && !typedByLead(i.score),
			decidedBy: scoreDecidedBy(i.score, i.reports.length > 0)
		})),
		reports: reports.sort((a, b) => a.reportedAt.getTime() - b.reportedAt.getTime()),
		decidedBefore: all.some((i) => isOpen(i) && !!i.score?.decision),
		hqOnly: hqOnly(all),
		seen: seenOf(all)
	};
}

/** Every open conflict, for HQ, oldest first. */
export async function listConflicts(competitionId: string, now = new Date()): Promise<HqConflictView[]> {
	const [open, leads, name] = await Promise.all([openConflicts(competitionId), leadsSeen(competitionId), namesOf(competitionId, [])]);
	return open.map(({ c, items }) => {
		const view = viewOf(c, items, name);
		const leadsSeenAt = leads.get(c.stationId) ?? [];
		const wait = { openedAt: c.createdAt, hqOnly: view.hqOnly, leadsSeenAt };
		const alarmAt = conflictAlarmAt(wait);
		const waiting = waitsForLead(wait, now);
		const gone = waiting ? leadsGoneAt(leadsSeenAt) : null;
		return { ...view, waitsForLead: waiting, alarmAt, checkAt: earliest([alarmAt, ...(gone ? [gone] : [])].filter((t) => t > now)) };
	});
}

/** Every open conflict at the stations of a lead's phone, with others' names and comments: only for a phone that is a lead now. */
export async function conflictsForLead(competitionId: string, stationIds: string[], deviceId: string): Promise<LeadConflict[]> {
	const [open, name] = await Promise.all([openConflicts(competitionId, stationIds), namesOf(competitionId, [])]);
	return open.map(({ c, items }) => {
		const view = viewOf(c, items, name);
		return {
			id: view.id,
			patrolId: view.patrolId,
			stationId: view.stationId,
			at: view.createdAt.toISOString(),
			hqOnly: view.hqOnly,
			decidedBefore: view.decidedBefore,
			seen: view.seen,
			items: view.items.map(({ itemId, open, score, apart, decidedBy }) => ({
				itemId,
				open,
				score: score && { points: score.points, stylePoints: score.stylePoints },
				apart,
				...(decidedBy ? { decidedBy } : {})
			})),
			reports: view.reports.map((r) => ({
				deviceId: r.deviceId,
				by: r.name,
				at: r.reportedAt.toISOString(),
				withdrawn: r.withdrawn,
				values: r.values,
				note: r.note,
				counts: r.counts,
				countsNow: r.countsNow,
				missing: r.missingItemIds,
				partlyAgrees: r.partlyAgrees,
				mine: r.deviceId === deviceId
			}))
		};
	});
}

/** Which scores have a report behind them, by `patrolId|itemId`: true when a phone other than this one has an active one. */
export async function reportedByOthers(deviceId: string, itemIds: string[]): Promise<Map<string, boolean>> {
	if (!itemIds.length) return new Map();
	const rows = await db
		.select({
			patrolId: schema.report.patrolId,
			itemId: schema.report.itemId,
			others: sql<boolean>`bool_or(${schema.report.state} = 'active' and ${schema.report.deviceId} <> ${deviceId})`
		})
		.from(schema.report)
		.where(and(inArray(schema.report.itemId, itemIds), schema.ofPresentPatrol(schema.report)))
		.groupBy(schema.report.patrolId, schema.report.itemId);
	return new Map(rows.map((r) => [`${r.patrolId}|${r.itemId}`, r.others]));
}

export async function listParked(competitionId: string): Promise<ParkedView[]> {
	const open = await db
		.select()
		.from(schema.scoreConflict)
		.where(and(eq(schema.scoreConflict.competitionId, competitionId), eq(schema.scoreConflict.status, 'open'), schema.ofPresentPatrol(schema.scoreConflict)))
		.orderBy(asc(schema.scoreConflict.createdAt));
	if (!open.length) return [];
	const stations = await loadStations(competitionId);
	const stationOf = new Map(stations.flatMap((s) => s.items.map((i) => [i.id, s.id])));
	const rows = await loadRows(db, [...new Set(open.map((c) => c.patrolId))], [...new Set(open.flatMap((c) => stationOf.get(c.itemId) ?? []))]);
	const rowOf = (c: { patrolId: string; itemId: string }) => rows.get(`${c.patrolId}|${stationOf.get(c.itemId)}`)?.find((i) => i.item.id === c.itemId);
	const name = await namesOf(
		competitionId,
		open.flatMap((c) => [c.incoming.userId, rowOf(c)?.score?.userId])
	);
	return open.map((c) => {
		const i = rowOf(c);
		const s = activeScore(i?.score) && i?.score;
		const inc = c.incoming;
		return {
			id: c.id,
			createdAt: c.createdAt,
			patrolId: c.patrolId,
			itemId: c.itemId,
			quarantined: c.kind === 'quarantine',
			reason: inc.reason ?? null,
			current: s ? { points: s.points, stylePoints: s.stylePoints, by: name(s.deviceId, s.userId) } : null,
			incoming: inc.type === 'VoidScore' ? null : { points: inc.points ?? inc.raw?.value ?? 0, stylePoints: inc.stylePoints ?? inc.raw?.style ?? 0 },
			by: name(inc.deviceId, inc.userId) ?? inc.deviceName ?? null,
			seen: i ? seenOf([i]) : ''
		};
	});
}

/** Reports withdrawn while the patrol kept a score, newest first: the score's history does not show them. */
export async function quietWithdrawals(competitionId: string, limit: number) {
	return db
		.select({
			id: schema.report.id,
			at: schema.report.withdrawnAt,
			itemId: schema.report.itemId,
			points: schema.report.points,
			stylePoints: schema.report.stylePoints,
			patrolNumber: schema.patrol.number,
			patrolName: schema.patrol.name,
			by: schema.device.displayName
		})
		.from(schema.report)
		.innerJoin(schema.patrol, eq(schema.patrol.id, schema.report.patrolId))
		.innerJoin(schema.device, eq(schema.device.id, schema.report.deviceId))
		.where(and(eq(schema.report.competitionId, competitionId), eq(schema.report.state, 'withdrawn'), eq(schema.report.scoreKept, true)))
		.orderBy(desc(schema.report.withdrawnAt))
		.limit(limit);
}

/** Who has decided conflicts about a patrol, for its history. `asLead`: a station lead did, and not HQ. */
export async function decisionsAbout(patrolId: string): Promise<{ stationId: string; at: Date; by: string; asLead: boolean }[]> {
	const c = schema.conflict;
	const rows = await db
		.select({ stationId: c.stationId, at: c.resolvedAt, user: schema.appUser.name, lead: schema.device.displayName })
		.from(c)
		.leftJoin(schema.appUser, eq(schema.appUser.id, c.resolvedBy))
		.leftJoin(schema.device, eq(schema.device.id, c.resolvedByDevice))
		.where(and(eq(c.patrolId, patrolId), or(isNotNull(c.resolvedBy), isNotNull(c.resolvedByDevice))));
	return rows.map((r) => ({ stationId: r.stationId, at: r.at!, by: (r.user ?? r.lead)!, asLead: r.user === null }));
}
