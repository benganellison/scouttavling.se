/** The competition's change feed, `change_log`. It is written by `recordChange` (inCompetition.ts). */
import { eq, max } from 'drizzle-orm';
import { db, schema } from './db/index.ts';

/**
 * `device`: with the phone's id when it joined, was disconnected or got or lost the role of station lead.
 * `comment`: with the conflict's id; for HQ and the station's leads only.
 */
export type ChangeKind = 'score' | 'patrol' | 'station' | 'competition' | 'message' | 'conflict' | 'device' | 'comment';

export interface Change {
	kind: ChangeKind;
	entityId: string | null;
}

/** Latest change_log seq for a competition (0 when nothing has been logged). */
export async function latestSeq(competitionId: string): Promise<number> {
	const [row] = await db
		.select({ seq: max(schema.changeLog.seq) })
		.from(schema.changeLog)
		.where(eq(schema.changeLog.competitionId, competitionId));
	return Number(row?.seq ?? 0);
}
