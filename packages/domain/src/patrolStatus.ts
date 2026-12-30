/**
 * What a patrol's status means (the five questions below), and how it changes.
 *
 * Status rules applied when a score is accepted (one place for phone,
 * HQ correction and paper entry). Pure: the caller loads the facts.
 *
 *  registered → active   any accepted score ("evidently out on the course")
 *  → finished            score at a finish-role station (or an AUTO_ON_SCAN item)
 *                        on the competition's last day, or the competition has no days
 *  → camp                the same on an earlier day ("I läger", done for the day)
 *  camp → active         a score from a day later than the day the patrol went to camp
 *
 * A finish report from a day earlier than the latest day the patrol has been seen (a phone that
 * synced overnight) changes nothing, and a finish station without a day counts as that latest day.
 *
 * Resigned patrols are never touched and finished patrols are never downgraded.
 */

/** Every patrol status, in the order they are shown (lists, filters, the desk). The one definition. */
export const PATROL_STATUSES = ['registered', 'active', 'camp', 'finished', 'resigned'] as const;
export type PatrolStatusValue = (typeof PATROL_STATUSES)[number];

/**
 * What a patrol's status means for the competition. Five separate questions: ask the one you mean
 * instead of comparing status values, so that one answer can change without the others.
 */
interface StatusAnswers {
	takesSpot: boolean;
	expectedAtStations: boolean;
	ranked: boolean;
	owesFee: boolean;
	tookPart: boolean;
}

const ANSWERS: Record<PatrolStatusValue, StatusAnswers> = {
	registered: { takesSpot: true, expectedAtStations: true, ranked: true, owesFee: true, tookPart: true },
	active: { takesSpot: true, expectedAtStations: true, ranked: true, owesFee: true, tookPart: true },
	camp: { takesSpot: true, expectedAtStations: true, ranked: true, owesFee: true, tookPart: true },
	finished: { takesSpot: true, expectedAtStations: true, ranked: true, owesFee: true, tookPart: true },
	resigned: { takesSpot: false, expectedAtStations: false, ranked: false, owesFee: false, tookPart: false }
};

export type StatusQuestion = (status: PatrolStatusValue) => boolean;

/** Does it take one of the competition's spots (max patrols, patrols per class)? */
export const takesSpot: StatusQuestion = (status) => ANSWERS[status].takesSpot;
/** Should stations, start lists, score cards and protocols count on it coming? */
export const expectedAtStations: StatusQuestion = (status) => ANSWERS[status].expectedAtStations;
/** Is it in the results of its class? */
export const isRanked: StatusQuestion = (status) => ANSWERS[status].ranked;
/** Is the fee still due if it has not been paid? */
export const owesFee: StatusQuestion = (status) => ANSWERS[status].owesFee;
/** Does it count as one of the patrols that took part in the edition? */
export const tookPart: StatusQuestion = (status) => ANSWERS[status].tookPart;

/** The statuses that answer yes, for a database filter. */
export const statusesWhere = (question: StatusQuestion): PatrolStatusValue[] => PATROL_STATUSES.filter(question);

export interface StatusFacts {
	current: PatrolStatusValue;
	/** The station has role 'finish' or the item is AUTO_ON_SCAN. */
	finishTrigger: boolean;
	/** Position of the score's station's day in the competition (0-based); null = station has no day. */
	stationDay: number | null;
	/** Number of days in the competition (0 = no days). */
	dayCount: number;
	/**
	 * Day (position) the patrol went to camp: the day of its latest other active
	 * score at a finish station. null = unknown (e.g. set manually at the desk).
	 */
	campDay: number | null;
	/** Latest day (position) the patrol has been seen at any station (its other active scores). */
	latestDay?: number | null;
}

/** A report that sends a patrol to I läger / I mål: a check-in at a finish station, or an AUTO_ON_SCAN item. */
export const isFinishReport = (r: { role: string | null; mode: string }) => r.role === 'finish' || r.mode === 'AUTO_ON_SCAN';

/**
 * Undoing the report that sent a patrol to "I läger"/"I mål" (a wrong patrol scanned at Mål) takes
 * it back: to "På banan" when it has other reports, else "Anmäld". Another finish report that still
 * stands keeps the status, and so does undoing any other report. Resigned patrols are never touched.
 * Returns the new status, or null to leave it.
 */
export function statusAfterUndo(f: {
	current: PatrolStatusValue;
	undone: { role: string | null; mode: string };
	/** The patrol's active reports after the undo. */
	remaining: readonly { role: string | null; mode: string }[];
}): PatrolStatusValue | null {
	if (f.current !== 'camp' && f.current !== 'finished') return null;
	if (!isFinishReport(f.undone)) return null;
	if (f.remaining.some(isFinishReport)) return null;
	return f.remaining.length ? 'active' : 'registered';
}

/**
 * The start & finish desk: what scanning a patrol pass does. Anmäld → På banan → I mål. On a
 * competition day that is not the last one, På banan → I läger instead, and the next morning
 * I läger → På banan; a second scan the same evening leaves the patrol in camp. Dates are
 * YYYY-MM-DD in competition time (Europe/Stockholm). null = nothing to change.
 */
export function deskScanNext(f: {
	current: PatrolStatusValue;
	today: string;
	startDate: string;
	endDate: string;
	/** The date the patrol went to camp, if it is in camp. */
	campDate: string | null;
}): PatrolStatusValue | null {
	const earlierDay = f.startDate < f.endDate && f.today >= f.startDate && f.today < f.endDate;
	switch (f.current) {
		case 'registered':
			return 'active';
		case 'active':
			return earlierDay ? 'camp' : 'finished';
		case 'camp':
			return f.campDate && f.campDate < f.today ? 'active' : null;
		case 'finished':
		case 'resigned':
			return null;
	}
}

/** The status the patrol should move to, or null to leave it as it is. */
export function nextPatrolStatus(f: StatusFacts): PatrolStatusValue | null {
	if (f.current === 'resigned' || f.current === 'finished') return null;
	if (f.finishTrigger) {
		const latest = f.latestDay ?? null;
		if (f.stationDay !== null && latest !== null && f.stationDay < latest) return null; // late report from an earlier day
		const day = f.stationDay ?? latest;
		const lastDay = f.dayCount === 0 || (day !== null && day >= f.dayCount - 1);
		const target: PatrolStatusValue = lastDay ? 'finished' : 'camp';
		return target === f.current ? null : target;
	}
	if (f.current === 'registered') return 'active';
	if (f.current === 'camp') {
		if (f.stationDay === null) return null;
		if (f.campDay === null || f.stationDay > f.campDay) return 'active';
		return null;
	}
	return null;
}
