/** The admin pages' live channel: the server's `depends()` key and the SSE address must match. */
export const liveKey = (slug: string) => `live:${slug}`;
export const liveEventsUrl = (slug: string) => `/api/v1/live/${slug}/events`;

/** How long until a page should load again by itself: a delay and not a time, since the browser's clock may be wrong. */
export interface NextCheck {
	inMs: number;
}
export function nextCheck(times: (Date | null)[], now: number): NextCheck | null {
	const ahead = times.filter((t) => t !== null).map((t) => t.getTime() - now);
	return ahead.length ? { inMs: Math.max(0, Math.min(...ahead)) } : null;
}

/** Who an open conflict waits for, as HQ's page tells it. */
export type ConflictWaitState =
	/** Only HQ can decide it. */
	| 'hq'
	/** The station has a lead, who still has time. */
	| 'waiting'
	/** The station has a lead, but it has been open too long. */
	| 'late'
	/** The station has no lead now. */
	| 'alone';
export function conflictWaitState(c: { hqOnly: boolean; waitsForLead: boolean; alarmAt: Date }, now: number): ConflictWaitState {
	if (c.hqOnly) return 'hq';
	if (!c.waitsForLead) return 'alone';
	return c.alarmAt.getTime() > now ? 'waiting' : 'late';
}
