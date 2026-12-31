/**
 * Migration 0006 (remove and restore) on a database that already has patrols: a throwaway database is
 * migrated up to 0005, filled with invented patrols, and compared before and after.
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

describe.skipIf(!ok)('migration 0006 on existing patrols (database)', () => {
	it('keeps every patrol and member as it is, none of them removed, and the previous version can still save them', async () => {
		const name = `migration_test_${randomBytes(4).toString('hex')}`;
		const admin = postgres(URL_!, { max: 1, onnotice: () => {} });
		const url = new URL(URL_!);
		url.pathname = `/${name}`;
		await admin`create database ${admin(name)}`;
		const sql = postgres(url.href, { max: 1, onnotice: () => {} });
		try {
			for (const e of entries.filter((e) => e.idx < 6)) for (const s of statements(e.tag)) await sql.unsafe(s);
			const [comp] = await sql`insert into competition (slug, name, start_date, end_date, patrol_code_key)
				values ('gammal', 'Gammal tävling', '2026-05-16', '2026-05-16', 'k') returning id`;
			const patrols = await sql`insert into patrol (competition_id, number, name, contact_name, contact_is_leader, status, manage_token_hash) values
				(${comp.id}, 101, 'Ekorrarna', null, true, 'finished', 'hash'),
				(${comp.id}, 102, 'Vargarna', 'Kim Testsson', false, 'resigned', null) returning id`;
			await sql`insert into member (patrol_id, first_name, last_name, is_leader) values
				(${patrols[0].id}, 'Alva', 'Ek', true), (${patrols[0].id}, 'Bo', '', false), (${patrols[1].id}, 'Cleo', 'Påhittad', false)`;
			const rows = async (patrol = 'patrol', member = 'member') => ({
				patrols: [...(await sql`select * from ${sql(patrol)} order by number`)],
				members: [...(await sql`select * from ${sql(member)} order by id`)]
			});
			const before = await rows();
			expect([before.patrols.length, before.members.length]).toEqual([2, 3]);

			for (const s of statements(entries.find((e) => e.idx === 6)!.tag)) await sql.unsafe(s);

			const none = { removed_at: null, removed_by: null, removed_via: null };
			const expected = { patrols: before.patrols.map((p) => ({ ...p, ...none })), members: before.members.map((m) => ({ ...m, ...none })) };
			expect(await rows()).toEqual(expected);
			expect(await rows('patrol_present', 'member_present')).toEqual(expected);
			expect([...(await sql`select * from retired_patrol_number`)]).toEqual([]);

			// The previous version serves until the new one has started: it knows nothing of the new columns.
			await sql`insert into patrol (competition_id, number, name) values (${comp.id}, 103, 'Lodjuren')`;
			await sql`delete from member where patrol_id = ${patrols[0].id}`;
			await sql`delete from patrol where id = ${patrols[1].id}`;
			expect((await rows('patrol_present', 'member_present')).patrols.map((p) => p.number)).toEqual([101, 103]);
		} finally {
			await sql.end();
			await admin`drop database ${admin(name)}`;
			await admin.end();
		}
	});
});
