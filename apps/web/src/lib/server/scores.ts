import { and, asc, desc, eq, ne, sql } from 'drizzle-orm';
import { isFinishReport, nextPatrolStatus, sameScore, statusAfterUndo, type DecidedBy, type ScoreDecision, type ScoreItemDef } from '@scouttavling/domain';
import { schema, type CompRow, type Tx } from './db/index.ts';
import { recordChange } from './changes.ts';
import { setPatrolStatus } from './patrolStatus.ts';

/**
 * The score row: writing it, its history (score_revision), the change feed and the patrol status that
 * follows from it. Who may change a score, and to what, is decided in reports.ts, the only caller of
 * setScore and clearScore.
 */

export type ItemRow = typeof schema.scoreItem.$inferSelect;

/** DB row → domain definition. Style needs both the competition and the item switch on. */
export function itemDef(item: ItemRow, comp: Pick<CompRow, 'styleEnabled'>): ScoreItemDef {
	return {
		id: item.id,
		name: item.name,
		mode: item.mode,
		min: item.min,
		max: item.max,
		distinctValues: item.distinctValues ?? undefined,
		countMultiplier: item.countMultiplier ?? undefined,
		styleEnabled: comp.styleEnabled && item.styleEnabled,
		styleMin: item.styleMin,
		styleMax: item.styleMax,
		countsForTiebreak: item.countsForTiebreak
	};
}

export type ScoreRow = typeof schema.score.$inferSelect;

/** Who caused a change, for the history and the patrol status. */
export interface Actor {
	origin: 'device' | 'admin';
	deviceId?: string | null;
	userId?: string | null;
	commandId?: string | null;
	reason?: string | null;
	/** The phone decides as station lead. Otherwise a decision is HQ's. */
	lead?: boolean;
	/** When it happened (a phone's clock, capped at now). Default: now. */
	at?: Date | null;
}

/** Who the row says decided: written together with every decision, and null without one. */
export const deciderOf = (decision: ScoreDecision | null, by: Pick<Actor, 'lead'>): DecidedBy | null => (decision ? (by.lead ? 'lead' : 'hq') : null);

/** A station lead typed this score. It has `origin` admin, since no report is behind it, and the lead's phone. */
export const typedByLead = (s: Pick<ScoreRow, 'origin' | 'decidedBy'>) => s.origin === 'admin' && s.decidedBy === 'lead';

export interface ScoreTarget {
	competitionId: string;
	patrolId: string;
	item: ItemRow;
}

export interface NewScore {
	points: number;
	stylePoints: number;
	raw: { value: number; style: number | null };
	note?: string | null;
	/** `device`: a phone's report. `admin`: typed by HQ, or by a station lead (then with their `deviceId`). */
	origin: 'device' | 'admin';
	deviceId: string | null;
	userId: string | null;
	/** When the patrol was at the station: only a phone there knows. */
	scoredAt: Date | null;
	decision: ScoreDecision | null;
}

/**
 * Patrol status follows the scores (rules in @scouttavling/domain nextPatrolStatus):
 * first score → "På banan"; a finish-role station or an AUTO_ON_SCAN item → "I läger"
 * on earlier days, "I mål" on the last day (or when there are no days); a score from
 * a later day brings a camp patrol back on the course. Lives here so phone, HQ
 * correction and paper entry behave the same. Resigned/finished are never touched.
 */
async function applyStatusRules(tx: Tx, w: ScoreTarget, by: Actor) {
	const { item } = w;
	const [p] = await tx
		.select({ id: schema.patrolWithRemoved.id, status: schema.patrolWithRemoved.status })
		.from(schema.patrolWithRemoved)
		.where(eq(schema.patrolWithRemoved.id, w.patrolId))
		.for('update')
		.limit(1);
	if (!p || p.status === 'resigned' || p.status === 'finished') return;
	const [st] = await tx
		.select({ dayId: schema.station.dayId, role: schema.station.role })
		.from(schema.station)
		.where(eq(schema.station.id, item.stationId))
		.limit(1);
	const days = await tx
		.select({ id: schema.day.id })
		.from(schema.day)
		.where(eq(schema.day.competitionId, w.competitionId))
		.orderBy(asc(schema.day.sort), asc(schema.day.date));
	const dayIndex = (id: string | null | undefined) => {
		const i = id ? days.findIndex((d) => d.id === id) : -1;
		return i < 0 ? null : i;
	};

	// The patrol's other active scores: where it has been, and on which days.
	const others = await tx
		.select({ dayId: schema.station.dayId, role: schema.station.role, mode: schema.scoreItem.mode })
		.from(schema.score)
		.innerJoin(schema.scoreItem, eq(schema.scoreItem.id, schema.score.itemId))
		.innerJoin(schema.station, eq(schema.station.id, schema.scoreItem.stationId))
		.where(and(eq(schema.score.patrolId, p.id), eq(schema.score.state, 'active'), ne(schema.score.itemId, item.id)))
		.orderBy(desc(schema.score.updatedAt));
	let latestDay: number | null = null;
	for (const o of others) {
		const d = dayIndex(o.dayId);
		if (d !== null && (latestDay === null || d > latestDay)) latestDay = d;
	}
	let campDay: number | null = null;
	if (p.status === 'camp') {
		// The day of the finish station that put the patrol in camp (its latest other finish score)…
		const fin = others.find(isFinishReport);
		if (fin) campDay = dayIndex(fin.dayId);
		// …or, when camp was set by hand, the latest day it was seen.
		else
			for (const o of others) {
				const d = dayIndex(o.dayId);
				if (d !== null && (campDay === null || d > campDay)) campDay = d;
			}
	}

	const next = nextPatrolStatus({
		current: p.status,
		finishTrigger: isFinishReport({ role: st?.role ?? null, mode: item.mode }),
		stationDay: dayIndex(st?.dayId),
		dayCount: days.length,
		campDay,
		latestDay
	});
	if (!next) return;
	await setPatrolStatus(tx, {
		competitionId: w.competitionId,
		patrolId: p.id,
		from: p.status,
		to: next,
		deviceId: by.deviceId,
		userId: by.userId,
		at: by.at ?? new Date()
	});
}

/**
 * Lock order for every score write: the patrol row first, then the score, then change_seq (in
 * recordChange). Patrol edits, the start & finish desk and imports also take the patrol first,
 * so the two can never deadlock.
 */
export async function lockPatrol(tx: Tx, patrolId: string) {
	await tx.select({ id: schema.patrolWithRemoved.id }).from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, patrolId)).for('update').limit(1);
}

/** Applies statusAfterUndo (packages/domain) after a report is voided. */
async function statusAfterVoid(tx: Tx, w: ScoreTarget, by: Actor) {
	const [p] = await tx
		.select({ id: schema.patrolWithRemoved.id, status: schema.patrolWithRemoved.status })
		.from(schema.patrolWithRemoved)
		.where(eq(schema.patrolWithRemoved.id, w.patrolId))
		.limit(1);
	if (!p || (p.status !== 'camp' && p.status !== 'finished')) return; // nothing to undo: skip the queries
	const [voided] = await tx
		.select({ role: schema.station.role, mode: schema.scoreItem.mode })
		.from(schema.scoreItem)
		.innerJoin(schema.station, eq(schema.station.id, schema.scoreItem.stationId))
		.where(eq(schema.scoreItem.id, w.item.id))
		.limit(1);
	if (!voided || !isFinishReport(voided)) return;
	const remaining = await tx
		.select({ role: schema.station.role, mode: schema.scoreItem.mode })
		.from(schema.score)
		.innerJoin(schema.scoreItem, eq(schema.scoreItem.id, schema.score.itemId))
		.innerJoin(schema.station, eq(schema.station.id, schema.scoreItem.stationId))
		.where(and(eq(schema.score.patrolId, p.id), eq(schema.score.state, 'active')));
	const next = statusAfterUndo({ current: p.status, undone: voided, remaining });
	if (!next) return;
	await setPatrolStatus(tx, { competitionId: w.competitionId, patrolId: p.id, from: p.status, to: next, deviceId: by.deviceId, userId: by.userId });
}

async function addRevision(tx: Tx, s: ScoreRow, by: Actor) {
	await tx.insert(schema.scoreRevision).values({
		scoreId: s.id,
		version: s.version,
		points: s.points,
		stylePoints: s.stylePoints,
		state: s.state,
		origin: by.origin,
		deviceId: by.deviceId ?? null,
		userId: by.userId ?? null,
		commandId: by.commandId ?? null,
		reason: by.reason ?? null
	});
	await recordChange(tx, s.competitionId, 'score', s.id);
}

/**
 * Makes `next` the score. The same points again are no new version, except when HQ takes them over from
 * a station lead; only whose they are and whether they are decided is updated. Call with the patrol locked.
 */
export async function setScore(tx: Tx, w: ScoreTarget, current: ScoreRow | undefined, next: NewScore, by: Actor): Promise<ScoreRow> {
	const { note, ...rest } = next;
	const values = { ...rest, decidedBy: deciderOf(next.decision, by) };
	if (!current) {
		const [row] = await tx
			.insert(schema.score)
			.values({ competitionId: w.competitionId, patrolId: w.patrolId, itemId: w.item.id, ...values, note: note ?? null })
			.returning();
		await addRevision(tx, row, by);
		await applyStatusRules(tx, w, by);
		return row;
	}
	// HQ typing the points a station lead decided makes them HQ's, and the history must show that.
	const takenOver = next.decision === 'hand' && !by.lead && current.decidedBy === 'lead';
	const unchanged = current.state === 'active' && sameScore(current, next) && !takenOver;
	const [row] = await tx
		.update(schema.score)
		.set({
			...values,
			...(note === undefined ? {} : { note }),
			state: 'active',
			...(unchanged ? {} : { version: current.version + 1, updatedAt: sql`now()` })
		})
		.where(eq(schema.score.id, current.id))
		.returning();
	if (!unchanged) {
		await addRevision(tx, row, by);
		await applyStatusRules(tx, w, by);
	}
	return row;
}

/** Leaves the patrol without a score for the item. The row stays, as `void`, with its history. */
export async function clearScore(tx: Tx, w: ScoreTarget, current: ScoreRow, decision: ScoreDecision | null, by: Actor): Promise<ScoreRow> {
	const was = current.state === 'active';
	const [row] = await tx
		.update(schema.score)
		.set({ decision, decidedBy: deciderOf(decision, by), state: 'void', ...(was ? { version: current.version + 1, updatedAt: sql`now()` } : {}) })
		.where(eq(schema.score.id, current.id))
		.returning();
	if (was) {
		await addRevision(tx, row, by);
		await statusAfterVoid(tx, w, by);
	}
	return row;
}
