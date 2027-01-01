/** Uses the database: import it the way the test imports `db`. */
import { inCompetition } from '../inCompetition.ts';
import { personalDataExport } from '../personalDataExport.ts';
import { withoutAccount } from '../right.ts';

export const personalDataFile = (competitionId: string) =>
	inCompetition(withoutAccount(competitionId), personalDataExport, { lock: 'alone', archived: 'allow' });
