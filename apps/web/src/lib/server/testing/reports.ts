/**
 * What reports.ts saves, each thing in a transaction of its own, for tests that do one thing at a time. Uses the
 * database: import it the way the test imports `db`.
 */
import { inCompetition, type HeldCompetition } from '../inCompetition.ts';
import * as reports from '../reports.ts';
import { withoutAccount } from '../right.ts';

interface InIt {
	competitionId: string;
}
const alone =
	<W, R>(save: (c: HeldCompetition, w: W) => Promise<R>) =>
	(w: W & InIt): Promise<R> =>
		inCompetition(withoutAccount(w.competitionId), (c) => save(c, w));

export const submitReport = alone(reports.submitReport);
export const withdrawReport = alone(reports.withdrawReport);
export const setNote = alone(reports.setNote);
export const parkReport = alone(reports.parkReport);
export const correctScore = alone(reports.correctScore);

type After<T> = T extends [unknown, ...infer Rest] ? Rest : never;
export const decideConflict = (competitionId: string, ...decision: After<Parameters<typeof reports.decideConflict>>) =>
	inCompetition(withoutAccount(competitionId), (c) => reports.decideConflict(c, ...decision));
export const decideParked = (competitionId: string, ...decision: After<Parameters<typeof reports.decideParked>>) =>
	inCompetition(withoutAccount(competitionId), (c) => reports.decideParked(c, ...decision));
