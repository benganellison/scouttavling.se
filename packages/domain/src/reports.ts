/**
 * From volunteers' reports to one score per item (ADR-0008, ADR-0014). Pure: the database side is
 * apps/web/src/lib/server/reports.ts.
 *
 * Until somebody has decided, the first report that is still active stands, and reports that differ
 * are open. After a decision the score stays as decided; only what volunteers do after it can open
 * the item again, and then only HQ decides.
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

/** `report`: a reported value was chosen. `hand`: HQ typed, kept or removed the score itself. */
export type ScoreDecision = 'report' | 'hand';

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
