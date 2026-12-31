/** Which of HQ's alarms somebody has acknowledged. In memory (ADR-0002); keys embed what triggered the alarm (dashboard.ts). */
const acks: Map<string, Set<string>> = ((globalThis as unknown as { __liveAcks?: Map<string, Set<string>> }).__liveAcks ??= new Map());

export function acknowledgeAlarm(competitionId: string, key: string) {
	const set = acks.get(competitionId) ?? new Set<string>();
	set.add(key);
	acks.set(competitionId, set);
}

export const acknowledged = (competitionId: string): ReadonlySet<string> => acks.get(competitionId) ?? new Set();

/**
 * For every way to restore a patrol, once it is committed: its open conflicts are back, and must alarm though
 * the same ones were acknowledged before. All of the competition's do, since one alarm is about several conflicts.
 */
export function forgetConflictAcks(competitionId: string) {
	const set = acks.get(competitionId);
	for (const key of set ?? []) if (key.startsWith('conflict:')) set!.delete(key);
}
