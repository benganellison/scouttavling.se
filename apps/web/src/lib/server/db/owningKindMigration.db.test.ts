/**
 * Migration 0007 (the kind of an owning organisation) on a database that already has competitions and series: a
 * throwaway database is migrated up to 0006, filled with invented ones, and compared before and after.
 */
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import postgres from 'postgres';
import { describe, expect, it } from 'vitest';
import { databaseReady, databaseUrl } from '../testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

const folder = new URL('../../../../drizzle/', import.meta.url);
const read = (file: string) => readFileSync(fileURLToPath(new URL(file, folder)), 'utf8');
const { entries } = JSON.parse(read('meta/_journal.json')) as { entries: { idx: number; tag: string }[] };
const statements = (tag: string) => read(`${tag}.sql`).split('--> statement-breakpoint');

describe.skipIf(!ok)('migration 0007 on existing competitions and series (database)', () => {
	it('makes every owning organisation a kår with the same number and name, and leaves those without one without', async () => {
		const name = `migration_test_${randomBytes(4).toString('hex')}`;
		const admin = postgres(URL_!, { max: 1, onnotice: () => {} });
		const url = new URL(URL_!);
		url.pathname = `/${name}`;
		await admin`create database ${admin(name)}`;
		const sql = postgres(url.href, { max: 1, onnotice: () => {} });
		try {
			for (const e of entries.filter((e) => e.idx < 7)) for (const s of statements(e.tag)) await sql.unsafe(s);
			await sql`insert into series (slug, name, owner_group_no, owner_group_name) values
				('a-serie', 'A', '901', 'Påhittsby scoutkår'), ('b-serie', 'B', null, null)`;
			await sql`insert into competition (slug, name, start_date, end_date, patrol_code_key, owner_group_no, owner_group_name, anonymised_at) values
				('a', 'A', '2026-05-16', '2026-05-16', 'k', '901', 'Påhittsby scoutkår', null),
				('b', 'B', '2026-05-16', '2026-05-16', 'k', null, null, null),
				('c', 'C', '2025-05-16', '2025-05-16', 'k', '902', 'Hittepå scoutkår', now())`;
			const rows = async () => ({
				series: [...(await sql`select * from series order by slug`)],
				competitions: [...(await sql`select * from competition order by slug`)]
			});
			const before = await rows();

			for (const s of statements(entries.find((e) => e.idx === 7)!.tag)) await sql.unsafe(s);

			const kinds = ['kar', null, 'kar'];
			expect(await rows()).toEqual({
				series: before.series.map((r, i) => ({ ...r, owner_group_kind: kinds[i] })),
				competitions: before.competitions.map((r, i) => ({ ...r, owner_group_kind: kinds[i] }))
			});

			// The previous version serves until the new one has started: it writes a number and a name, and no kind.
			await sql`insert into competition (slug, name, start_date, end_date, patrol_code_key, owner_group_no, owner_group_name)
				values ('d', 'D', '2027-05-16', '2027-05-16', 'k', '901', 'Påhittsby scoutkår')`;
			await sql`update competition set owner_group_no = '902', owner_group_name = 'Hittepå scoutkår' where slug = 'a'`;
			expect((await rows()).competitions.map((c) => [c.slug, c.owner_group_kind, c.owner_group_no])).toEqual([
				['a', 'kar', '902'],
				['b', null, null],
				['c', 'kar', '902'],
				['d', null, '901']
			]);
		} finally {
			await sql.end();
			await admin`drop database ${admin(name)}`;
			await admin.end();
		}
	});
});
