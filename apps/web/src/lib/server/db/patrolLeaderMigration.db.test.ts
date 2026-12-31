/**
 * Migration 0005 (patrol leader) on a database that already has patrols: a throwaway database is
 * migrated up to 0004, filled with invented patrols, and compared before and after.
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

describe.skipIf(!ok)('migration 0005 on existing patrols (database)', () => {
	it('keeps every patrol, contact and member as it is, and nobody becomes patrol leader', async () => {
		const name = `migration_test_${randomBytes(4).toString('hex')}`;
		const admin = postgres(URL_!, { max: 1, onnotice: () => {} });
		const url = new URL(URL_!);
		url.pathname = `/${name}`;
		await admin`create database ${admin(name)}`;
		const sql = postgres(url.href, { max: 1, onnotice: () => {} });
		try {
			for (const e of entries.filter((e) => e.idx < 5)) for (const s of statements(e.tag)) await sql.unsafe(s);
			const [comp] = await sql`insert into competition (slug, name, start_date, end_date, patrol_code_key)
				values ('gammal', 'Gammal tävling', '2026-05-16', '2026-05-16', 'k') returning id`;
			const patrols =
				await sql`insert into patrol (competition_id, number, name, contact_name, contact_phone, contact_email, contact_member_no, manage_token_hash) values
				(${comp.id}, 101, 'Ekorrarna', 'Kim Testsson', '070-123 45 67', 'kim@example.org', '3900101', 'hash'),
				(${comp.id}, 102, 'Vargarna', 'Alva Påhittad', null, null, null, null),
				(${comp.id}, 103, 'Lodjuren', '', '', '', '', null),
				(${comp.id}, 104, 'Uttrarna', null, null, null, null, null) returning id`;
			await sql`insert into member (patrol_id, first_name, last_name, troop_text) values
				(${patrols[0].id}, 'Alva', 'Ek', 'Testkåren'), (${patrols[0].id}, 'Bo', '', ''),
				(${patrols[1].id}, 'Alva', 'Påhittad', ''), (${patrols[2].id}, 'Cleo', 'Påhittad', '')`;
			const rows = async () => ({ patrols: await sql`select * from patrol order by number`, members: await sql`select * from member order by id` });
			const before = await rows();
			expect([before.patrols.length, before.members.length]).toEqual([4, 4]);

			for (const s of statements(entries.find((e) => e.idx === 5)!.tag)) await sql.unsafe(s);

			// Exactly the old rows, each with the new column set to "no".
			const after = await rows();
			expect([...after.patrols]).toEqual(before.patrols.map((p) => ({ ...p, contact_is_leader: false })));
			expect([...after.members]).toEqual(before.members.map((m) => ({ ...m, is_leader: false })));
		} finally {
			await sql.end();
			await admin`drop database ${admin(name)}`;
			await admin.end();
		}
	});
});
