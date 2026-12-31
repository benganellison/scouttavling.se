/** The list of what is personal, against the schema. No database: see anonymise.db.test.ts for what it does. */
import { getTableColumns, is } from 'drizzle-orm';
import { PgTable, pgTable, text } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import * as schema from './db/schema.ts';
import { exportedColumns, unclassifiedColumns } from './personalData.ts';

const tables = (Object.values(schema) as unknown[]).filter((t): t is PgTable => is(t, PgTable));

describe('the list of personal data', () => {
	it('says for every column in the schema whether it is personal', () => {
		// A name here is a column that must be added to personalData.ts (and docs/architecture/05 §4).
		expect(tables.length).toBeGreaterThan(25);
		expect(unclassifiedColumns(tables)).toEqual([]);
	});

	it('notices a new table and a new column', () => {
		const newTable = pgTable('allergy', { note: text('note') });
		expect(unclassifiedColumns([newTable])).toEqual(['allergy.note']);
		const patrol = pgTable('patrol', { number: text('number'), leaderPhone: text('leader_phone') });
		expect(unclassifiedColumns([patrol])).toEqual(['patrol.leader_phone']);
	});

	it('exports no column that by its name holds a secret', () => {
		const secrets = tables.flatMap((t) => Object.values(getTableColumns(t))).filter((c) => /token|secret|hash|sha|csrf|jwk|key|_enc$/.test(c.name));
		expect(secrets.map((c) => c.name)).toEqual(
			expect.arrayContaining(['manage_token_hash', 'follow_token_hash', 'follow_token_enc', 'secret_hash', 'secret_enc', 'public_jwk', 'patrol_code_key'])
		);
		const exported = new Set(exportedColumns());
		expect(exported.size).toBeGreaterThan(30);
		expect(secrets.filter((c) => exported.has(c)).map((c) => c.name)).toEqual([]);
	});
});
