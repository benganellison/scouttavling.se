/**
 * The one home of the contact's name. A contact who is the patrol leader has no name of their own: it is
 * read from the member who leads the patrol, so that a new name for the scout applies everywhere. Select
 * a patrol with `patrolColumns` wherever its contact or leader is shown, printed, searched or sent.
 */
import { getTableColumns, sql } from 'drizzle-orm';
import * as schema from './db/schema.ts';

// Written out in full: Drizzle leaves out the table's name in a query with one table, and "id" would then be the member's.
const patrol = (column: string) => sql`"patrol".${sql.identifier(column)}`;

export const leaderNameSql = sql<
	string | null
>`(${sql`select trim(l.first_name || ' ' || l.last_name) from ${schema.member} l where l.patrol_id = ${patrol('id')} and l.is_leader`})`;
export const contactNameSql = sql<string | null>`(${sql`case when ${patrol('contact_is_leader')} then ${leaderNameSql} else ${patrol('contact_name')} end`})`;

/** A patrol as it is read: `contactName` is the contact's name whoever it is, `leaderName` null without a patrol leader. */
export const patrolColumns = { ...getTableColumns(schema.patrol), contactName: contactNameSql, leaderName: leaderNameSql };
