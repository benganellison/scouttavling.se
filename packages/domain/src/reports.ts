/**
 * From volunteers' reports to one score per item (ADR-0008, ADR-0014). Pure: the database side is
 * apps/web/src/lib/server/reports.ts.
 *
 * Until somebody has decided, the first report that is still active stands, and reports that differ
 * are open. After a decision the score stays as decided; only what volunteers do after it can open
 * the item again. Then a station lead or HQ decides, but only HQ about what HQ has decided.
 */
export interface ScoreValue {
	points: number;
	stylePoints: number;
}

export interface ItemReport extends ScoreValue {
	/** A withdrawn report keeps its last value. */
	state: 'active' | 'withdrawn';
	/** A decision has taken this report, as it is now, into account. */
	settled: boolean;
}

/** `report`: a reported value was chosen. `hand`: somebody typed, kept or removed the score itself. */
export type ScoreDecision = 'report' | 'hand';

/** Who made a decision: HQ, or a station lead (kontrollansvarig) at their own station. */
export type DecidedBy = 'hq' | 'lead';

export interface ItemState<R extends ItemReport = ItemReport> {
	/** The score that counts now; null when there is none (or it was removed). */
	score: ScoreValue | null;
	decision: ScoreDecision | null;
	/** Oldest first. */
	reports: R[];
}

export const sameScore = (a: ScoreValue | null, b: ScoreValue | null): boolean =>
	a === b || (!!a && !!b && a.points === b.points && a.stylePoints === b.stylePoints);

const activeReports = <R extends ItemReport>(reports: R[]) => reports.filter((r) => r.state === 'active');

/** The report that counts while nobody has decided: the first one still active. */
export function standingReport<R extends ItemReport>(reports: R[]): R | null {
	return activeReports(reports)[0] ?? null;
}

/** Does this item need a decision? */
export function isItemOpen({ score, decision, reports }: ItemState): boolean {
	const active = activeReports(reports);
	if (!decision) return active.some((r) => !sameScore(r, active[0]));
	return reports.some((r) => {
		if (r.settled) return false;
		if (r.state === 'active') return !sameScore(r, score);
		// The chosen report was withdrawn, and nobody else reported the same.
		return decision === 'report' && sameScore(r, score) && !active.some((a) => sameScore(a, score));
	});
}

export interface ItemOwnership {
	/** Null when the item has never had a score. */
	score: { active: boolean; fromPhone: boolean; decision: ScoreDecision | null; decidedBy: DecidedBy | null } | null;
	/** Some phone has reported the item, also if it has withdrawn since. */
	reported: boolean;
}

/**
 * Is this item HQ's, so that no station lead may change it? Everything not known to be a lead's
 * decision counts: older decisions, and scores that were imported, on paper or have no report.
 */
export function isDecidedByHq({ score, reported }: ItemOwnership): boolean {
	if (!score) return false;
	if (score.decision) return score.decidedBy !== 'lead';
	return !score.fromPhone || (score.active && !reported);
}

/** How long a station's leads have to decide a conflict, and how long one counts as present after its phone was last heard. */
export const LEAD_WAIT_MS = 15 * 60_000;

/** When the last of the station's leads counts as gone; null when it has none. */
export function leadsGoneAt(leadsSeenAt: Date[]): Date | null {
	return leadsSeenAt.length ? new Date(Math.max(...leadsSeenAt.map((d) => d.getTime())) + LEAD_WAIT_MS) : null;
}

export interface ConflictWait {
	openedAt: Date;
	/** Only HQ can decide it. */
	hqOnly: boolean;
	/** When each lead's phone at the station was last in contact. */
	leadsSeenAt: Date[];
}

/** When HQ is alarmed about an open conflict: at once, or when the station's leads have had their time or are gone. */
export function conflictAlarmAt({ openedAt, hqOnly, leadsSeenAt }: ConflictWait): Date {
	const gone = leadsGoneAt(leadsSeenAt);
	if (hqOnly || !gone) return openedAt;
	const waited = openedAt.getTime() + LEAD_WAIT_MS;
	return new Date(Math.max(openedAt.getTime(), Math.min(waited, gone.getTime())));
}

/** Is there a lead at the station who can decide the conflict now? */
export function waitsForLead({ hqOnly, leadsSeenAt }: Omit<ConflictWait, 'openedAt'>, now: Date): boolean {
	const gone = leadsGoneAt(leadsSeenAt);
	return !hqOnly && !!gone && gone > now;
}
