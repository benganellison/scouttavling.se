import { sql } from 'drizzle-orm';
import type { Queryable } from '../db/index.ts';

/**
 * Every "table.column" in the database that has `text` in it, whatever the column's type: also JSON, arrays
 * and ids. Asks the database for its columns, so a new table is searched without anybody adding it.
 */
export async function whereStored(q: Queryable, text: string): Promise<string[]> {
	const columns = await q.execute<{ table: string; column: string }>(sql`
		select c.table_name as "table", c.column_name as "column"
		from information_schema.columns c
		join information_schema.tables t using (table_schema, table_name)
		where c.table_schema = 'public' and t.table_type = 'BASE TABLE' and c.data_type <> 'bytea'
		order by 1, 2`);
	const found: string[] = [];
	for (const { table, column } of columns) {
		const [row] = await q.execute<{ hit: boolean }>(
			sql`select exists (select 1 from ${sql.identifier(table)} where strpos(lower(${sql.identifier(column)}::text), ${text.toLowerCase()}) > 0) as hit`
		);
		if (row.hit) found.push(`${table}.${column}`);
	}
	return found;
}
