/**
 * The one home of the contact's name. A contact who is the patrol leader has no name of their own: it is
 * read from the member who leads the patrol, so that a new name for the scout applies everywhere. Select
 * a patrol with `patrolColumns` wherever its contact or leader is shown, printed, searched or sent, and with
 * `patrolColumnsWithRemoved` when it is read from `patrolWithRemoved`.
 */
import { getTableColumns, getTableName, getViewName, getViewSelectedFields, sql } from 'drizzle-orm';
import * as schema from './db/schema.ts';

/** The names for a query that reads patrols from `source`, the view or the table. */
function namesFrom(source: string) {
	// Written out in full: Drizzle leaves out the table's name in a query with one table, and "id" would then be the member's.
	const patrol = (column: string) => sql`${sql.identifier(source)}.${sql.identifier(column)}`;
	// From the table, so that it works for a removed patrol too. A removed member is never patrol leader (`member_leader_present`).
	const leaderName = sql<
		string | null
	>`(${sql`select trim(l.first_name || ' ' || l.last_name) from ${schema.memberWithRemoved} l where l.patrol_id = ${patrol('id')} and l.is_leader`})`;
	const contactName = sql<string | null>`(${sql`case when ${patrol('contact_is_leader')} then ${leaderName} else ${patrol('contact_name')} end`})`;
	return { contactName, leaderName };
}

/** A patrol as it is read: `contactName` is the contact's name whoever it is, `leaderName` null without a patrol leader. */
export const patrolColumns = { ...getViewSelectedFields(schema.patrol), ...namesFrom(getViewName(schema.patrol)) };
export const patrolColumnsWithRemoved = { ...getTableColumns(schema.patrolWithRemoved), ...namesFrom(getTableName(schema.patrolWithRemoved)) };
