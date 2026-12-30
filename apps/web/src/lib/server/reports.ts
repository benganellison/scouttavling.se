/**
 * Volunteers' reports, the scores that follow from them, and conflicts from first report to decision
 * (ADR-0008, ADR-0014). Phones, the conflict page, HQ's corrections and the dashboard all go through
 * here; nothing else writes `report`, `conflict` or `score_conflict`.
 *
 * - A phone changes and withdraws its own report only. It never changes another phone's.
 * - Until somebody decides, the first active report is the score. Reports that differ for the same
 *   item make one conflict per patrol and station.
 * - Once decided, the score only changes by HQ. What volunteers do later opens a conflict for HQ.
 * - A decision is refused when what it was based on has changed since it was shown.
 * - A phone has one comment per patrol and station, for HQ. It is stored on one of its rows there, and
 *   changing it changes nothing else about the report.
 *
 * Every write locks the patrol row first, so everything about one patrol happens in order.
 */
import { createHash } from 'node:crypto';
import { evaluate, InvalidScoreError, isItemOpen, sameScore, standingReport, type ScoreValue } from '@scouttavling/domain';
import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm';
import type { OwnReport, PackConflict, ReportedValue } from '#lib/field/protocol.ts';
import { recordChange } from './changes.ts';
import { db, schema, type Queryable, type Tx } from './db/index.ts';
import type { ConflictIncoming } from './db/schema.ts';
import { loadStations } from './queries.ts';
import { clearScore, itemDef, lockPatrol, setScore, type Actor, type ItemRow, type ScoreRow } from './scores.ts';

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
		public items: ItemRows[]
	) {}

	/** Locks the patrol; null when the patrol or the station is not in this competition. */
	static async lock(tx: Tx, competitionId: string, patrolId: string, stationId: string): Promise<PatrolAtStation | null> {
		await lockPatrol(tx, patrolId);
		const [owner] = await tx
			.select({ patrol: schema.patrol.competitionId, station: schema.station.competitionId })
			.from(schema.station)
			.innerJoin(schema.patrol, eq(schema.patrol.id, patrolId))
			.where(eq(schema.station.id, stationId))
			.limit(1);
		if (owner?.patrol !== competitionId || owner.station !== competitionId) return null;
		const at = new PatrolAtStation(tx, competitionId, patrolId, stationId, []);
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
	 * `rev` alone, so a decision HQ is about to make still goes through. False when nothing changed.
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
		// The score holds a copy of its report's comment. No new version: a decision HQ is about to make stands.
		for (const i of this.items) {
			const r = i.reports.find((x) => x.deviceId === deviceId);
			if (!r || !i.score || i.score.deviceId !== deviceId || i.score.note === r.note) continue;
			await this.tx.update(schema.score).set({ note: r.note }).where(eq(schema.score.id, i.score.id));
			i.score = { ...i.score, note: r.note };
		}
		return true;
	}

	/** HQ's page shows the comments of open conflicts. Without the conflict's id: phones need not fetch it. */
	async noteChanged() {
		if (this.openItems.length) await recordChange(this.tx, this.competitionId, 'conflict', null);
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

	async markDecided(i: ItemRows, decision: 'report' | 'hand') {
		if (i.score) [i.score] = await this.tx.update(schema.score).set({ decision }).where(eq(schema.score.id, i.score.id)).returning();
	}

	/** HQ typed this score. */
	async correct(i: ItemRows, value: ScoreValue & { raw: RawScore }, by: Actor) {
		i.score = await setScore(
			this.tx,
			this.target(i),
			i.score,
			{ ...value, origin: 'admin', deviceId: null, userId: by.userId ?? null, scoredAt: i.score?.scoredAt ?? null, decision: 'hand' },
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
		const [row] = await this.tx
			.select({ id: schema.conflict.id })
			.from(schema.conflict)
			.where(and(eq(schema.conflict.patrolId, this.patrolId), eq(schema.conflict.stationId, this.stationId), eq(schema.conflict.status, 'open')))
			.limit(1);
		const open = this.openItems.length > 0;
		let id = row?.id;
		if (open && !row) {
			[{ id }] = await this.tx
				.insert(schema.conflict)
				.values({ competitionId: this.competitionId, patrolId: this.patrolId, stationId: this.stationId })
				.returning({ id: schema.conflict.id });
		} else if (!open && row) {
			await this.tx
				.update(schema.conflict)
				.set({ status: 'resolved', resolvedAt: new Date(), resolvedBy: by.userId ?? null })
				.where(eq(schema.conflict.id, row.id));
		}
		// With its id: the phones at the station fetch the conflict again, also when no score changed.
		if (id) await recordChange(this.tx, this.competitionId, 'conflict', id);
		// A phone shows its report as a conflict until it hears that the conflict is over.
		for (const i of !open && row ? this.items : touched) if (i.score) await recordChange(this.tx, this.competitionId, 'score', i.score.id);
	}
}

/** Fingerprint of what a decision is based on. */
const seenOf = (items: ItemRows[]) =>
	createHash('sha256')
		.update(
			JSON.stringify(
				items.map(({ item, score, reports }) => [item.id, score?.version ?? 0, score?.state, score?.decision, reports.map((r) => [r.id, r.rev]).sort()])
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
		if (activeScore(i.score) && !i.score?.decision && !i.reports.length) await at.markDecided(i, 'hand');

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
			// HQ has already decided against this very report. The phone marks it as a conflict because of the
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

/** For a phone's pack: its own reports, and the conflicts they are in. Others' reports only there, without comments. */
export async function reportsOfPhone(deviceId: string, stationIds: string[]): Promise<PhoneReportsInPack> {
	const own = await db.select().from(schema.report).where(eq(schema.report.deviceId, deviceId));
	const key = (r: { patrolId: string; itemId: string }) => `${r.patrolId}|${r.itemId}`;
	const contested = new Set<string>();
	const conflicts: PackConflict[] = [];
	if (own.length && stationIds.length) {
		const open = await db
			.select({ competitionId: schema.conflict.competitionId, patrolId: schema.conflict.patrolId, stationId: schema.conflict.stationId })
			.from(schema.conflict)
			.where(and(inArray(schema.conflict.stationId, stationIds), eq(schema.conflict.status, 'open')))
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

// ---------- HQ ----------

export type CorrectResult =
	| { result: 'accepted' | 'duplicate'; version: number }
	/** The score changed after HQ's page showed it. */
	| { result: 'stale' }
	| { result: 'rejected'; reason: string };

/** HQ types a score. It is final, and decides an open conflict about that item. */
export async function correctScore(w: {
	competitionId: string;
	patrolId: string;
	itemId: string;
	raw: RawScore;
	/** The version HQ's page showed; null = no score. */
	baseVersion: number | null;
	userId: string;
	reason?: string | null;
}): Promise<CorrectResult> {
	return db.transaction(async (tx) => {
		const stationId = await stationOfItem(tx, w.itemId);
		const at = stationId && (await PatrolAtStation.lock(tx, w.competitionId, w.patrolId, stationId));
		if (!at) return { result: 'rejected', reason: 'Okänd kontroll' };
		const i = at.get(w.itemId);
		const evaluated = await evaluateFor(tx, w.competitionId, i.item, w.raw);
		if (!evaluated.ok) return { result: 'rejected', reason: evaluated.reason };
		if (sameScore(activeScore(i.score), evaluated.value) && !isOpen(i)) return { result: 'duplicate', version: i.score!.version };
		if ((i.score?.version ?? null) !== w.baseVersion && !(i.score?.state === 'void' && w.baseVersion === null)) return { result: 'stale' };
		const by: Actor = { origin: 'admin', userId: w.userId, reason: w.reason };
		await at.correct(i, { ...evaluated.value, raw: w.raw }, by);
		await at.conclude(by);
		return { result: 'accepted', version: i.score!.version };
	});
}

export type Choice =
	/** This phone's report counts, for the whole station. `rest`: scores for items it did not report. */
	| { use: 'report'; deviceId: string; rest?: 'keep' | 'drop' }
	/** Only when somebody has decided before: the score stays, or goes. */
	| { use: 'current' | 'none' };

export type DecideResult = { ok: true; message: string } | { ok: false; status: 400 | 404 | 409; message: string };
const refused = (status: 400 | 404 | 409, message: string): DecideResult => ({ ok: false, status, message });
const GONE = 'Konflikten är redan löst';
const CHANGED = 'Konflikten har ändrats. Titta igen innan du bestämmer.';

/** Items the phone did not report, that have or could have a score from somebody else. */
const missingFrom = (items: ItemRows[], deviceId: string) => items.filter((i) => activeScore(i.score) && !activeOf(i, deviceId) && !isKept(i));
/** HQ has typed this score and nothing has come in since: no choice of report changes it. */
const isKept = (i: ItemRows) => i.score?.decision === 'hand' && !isOpen(i);

export async function decideConflict(competitionId: string, id: string, choice: Choice, seen: string, userId: string): Promise<DecideResult> {
	return db.transaction(async (tx) => {
		const [c] = await tx
			.select()
			.from(schema.conflict)
			.where(and(eq(schema.conflict.id, id), eq(schema.conflict.competitionId, competitionId)))
			.limit(1);
		if (!c) return refused(404, GONE);
		const at = await PatrolAtStation.lock(tx, competitionId, c.patrolId, c.stationId);
		// Read again now that the patrol is locked: somebody else may just have decided.
		const [now] = await tx.select({ status: schema.conflict.status }).from(schema.conflict).where(eq(schema.conflict.id, id));
		if (!at || now.status !== 'open') return refused(404, GONE);
		if (seenOf(at.items) !== seen) return refused(409, CHANGED);
		const by: Actor = { origin: 'admin', userId, reason: 'Konflikt avgjord' };

		if (choice.use === 'report') {
			const { deviceId, rest } = choice;
			if (!at.items.some((i) => activeOf(i, deviceId))) return refused(400, 'Rapporten finns inte längre');
			const missing = missingFrom(at.items, deviceId);
			if (missing.length && !rest) return refused(400, `Välj om poängen för ${missing.map((i) => i.item.name).join(', ')} ska behållas.`);
			for (const i of at.items) {
				if (isKept(i)) continue;
				const r = activeOf(i, deviceId);
				if (r) await at.use(i, r, 'report', by);
				else if (activeScore(i.score)) {
					if (rest === 'keep') await at.markDecided(i, 'report');
					else await at.clear(i, 'report', by);
				}
				await at.settle(i);
			}
		} else {
			if (!at.openItems.some((i) => i.score?.decision)) return refused(400, 'Välj en av rapporterna');
			for (const i of at.openItems) {
				if (choice.use === 'none') await at.clear(i, 'hand', by);
				else await at.markDecided(i, 'hand');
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
		if (!at || now.status !== 'open') return refused(404, GONE);
		let message = 'Rapporten används inte.';
		if (choice === 'use') {
			const i = at.get(parked.itemId);
			if (seenOf([i]) !== seen) return refused(409, CHANGED);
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
				if (!evaluated.ok) return refused(400, `Kunde inte spara: ${evaluated.reason}`);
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

// ---------- what HQ sees ----------

/** Everything waiting for a decision, newest first (for the alarm). */
export async function openDecisions(competitionId: string): Promise<{ id: string; createdAt: Date }[]> {
	const [conflicts, parked] = await Promise.all([
		db
			.select({ id: schema.conflict.id, createdAt: schema.conflict.createdAt })
			.from(schema.conflict)
			.where(and(eq(schema.conflict.competitionId, competitionId), eq(schema.conflict.status, 'open'))),
		db
			.select({ id: schema.scoreConflict.id, createdAt: schema.scoreConflict.createdAt })
			.from(schema.scoreConflict)
			.where(and(eq(schema.scoreConflict.competitionId, competitionId), eq(schema.scoreConflict.status, 'open')))
	]);
	return [...conflicts, ...parked].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
}

export interface ReportView {
	deviceId: string;
	name: string;
	/** On the phone, when the patrol was reported. */
	reportedAt: Date;
	withdrawn: boolean;
	/** One per item, in the conflict's order; null = not reported. */
	values: (ScoreValue | null)[];
	/** The volunteer's comment to HQ. */
	note: string | null;
	/** Per item: the score comes from this report. */
	counts: boolean[];
	/** Every score here comes from this report. */
	countsNow: boolean;
	/** Items with a score that this report says nothing about: HQ must say what happens to them. */
	missing: string[];
	/** Some of its scores are the same as another report's. */
	partlyAgrees: boolean;
}

export interface ConflictView {
	id: string;
	createdAt: Date;
	patrolId: string;
	stationId: string;
	/** `apart`: the score comes from none of the reports shown. `byHq`: HQ gave it. */
	items: { name: string; open: boolean; score: ScoreValue | null; apart: boolean; byHq: boolean }[];
	reports: ReportView[];
	/** Somebody has decided before: the score can also be kept or removed. */
	decidedBefore: boolean;
	seen: string;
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

/** Does the score that counts now come from this report? Not when HQ typed it, or the report is withdrawn. */
const isScoreFrom = (i: ItemRows, r: ReportRow | undefined) =>
	!!r && r.state === 'active' && i.score?.origin === 'device' && i.score.deviceId === r.deviceId && sameScore(activeScore(i.score), r);

export async function listConflicts(competitionId: string): Promise<ConflictView[]> {
	const open = await db
		.select()
		.from(schema.conflict)
		.where(and(eq(schema.conflict.competitionId, competitionId), eq(schema.conflict.status, 'open')))
		.orderBy(asc(schema.conflict.createdAt));
	const rows = await loadRows(db, [...new Set(open.map((c) => c.patrolId))], [...new Set(open.map((c) => c.stationId))]);
	const name = await namesOf(competitionId, []);
	return open.map((c) => {
		const all = rows.get(`${c.patrolId}|${c.stationId}`) ?? [];
		const items = all.filter((i) => i.reports.length || activeScore(i.score));
		const phones = [...new Set(items.flatMap((i) => i.reports).map((r) => r.deviceId))];
		const reports = phones.map((deviceId): ReportView => {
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
				missing: missingFrom(all, deviceId).map((i) => i.item.name),
				partlyAgrees: items.some(
					(i, n) => mine[n]?.state === 'active' && i.reports.some((r) => r !== mine[n] && r.state === 'active' && sameScore(r, mine[n]!))
				)
			};
		});
		return {
			id: c.id,
			createdAt: c.createdAt,
			patrolId: c.patrolId,
			stationId: c.stationId,
			items: items.map((i) => ({
				name: i.item.name,
				open: isOpen(i),
				score: activeScore(i.score),
				apart: !!activeScore(i.score) && !i.reports.some((r) => isScoreFrom(i, r)),
				byHq: !!activeScore(i.score) && i.score?.origin !== 'device'
			})),
			reports: reports.sort((a, b) => a.reportedAt.getTime() - b.reportedAt.getTime()),
			decidedBefore: all.some((i) => isOpen(i) && !!i.score?.decision),
			seen: seenOf(all)
		};
	});
}

export async function listParked(competitionId: string): Promise<ParkedView[]> {
	const open = await db
		.select()
		.from(schema.scoreConflict)
		.where(and(eq(schema.scoreConflict.competitionId, competitionId), eq(schema.scoreConflict.status, 'open')))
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

/** Who has decided conflicts about a patrol, for its history. */
export async function decisionsAbout(patrolId: string) {
	return db
		.select({ stationId: schema.conflict.stationId, at: schema.conflict.resolvedAt, by: schema.appUser.name })
		.from(schema.conflict)
		.innerJoin(schema.appUser, eq(schema.appUser.id, schema.conflict.resolvedBy))
		.where(eq(schema.conflict.patrolId, patrolId));
}
