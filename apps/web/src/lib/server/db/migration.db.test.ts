/**
 * The migrations on a database with data from before station leads (0004): in a database of its own on
 * the dev/CI server, created and dropped here. Skipped when no database is reachable.
 */
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { drizzle } from 'drizzle-orm/postgres-js';
import { migrate } from 'drizzle-orm/postgres-js/migrator';
import postgres from 'postgres';
import { afterAll, describe, expect, it } from 'vitest';
import { databaseReady, databaseUrl } from '../testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);
const DRIZZLE = fileURLToPath(new URL('../../../../drizzle', import.meta.url));

describe.skipIf(!ok)('migration 0004 on old data (database)', () => {
	const name = `migration_test_${crypto.randomUUID().slice(0, 8)}`;
	const folder = mkdtempSync(join(tmpdir(), 'migrations-'));
	const server = postgres(URL_!, { max: 1, onnotice: () => {} });
	const url = new URL(URL_!);
	url.pathname = `/${name}`;
	let sql: postgres.Sql;

	afterAll(async () => {
		await sql?.end();
		await server.unsafe(`drop database if exists "${name}"`);
		await server.end();
		rmSync(folder, { recursive: true });
	});

	it('keeps everything: nobody is a lead, and old decisions are nobody else’s than HQ’s', async () => {
		await server.unsafe(`create database "${name}"`);
		sql = postgres(url.href, { max: 1, onnotice: () => {} });
		const apply = (migrationsFolder: string) =>
			migrate(drizzle(sql), { migrationsFolder, migrationsTable: '__drizzle_migrations', migrationsSchema: 'public' });
		cpSync(DRIZZLE, folder, { recursive: true });
		const journalFile = join(folder, 'meta/_journal.json');
		const journal = JSON.parse(readFileSync(journalFile, 'utf8')) as { entries: { idx: number }[] };
		writeFileSync(journalFile, JSON.stringify({ ...journal, entries: journal.entries.filter((e) => e.idx <= 3) }));
		await apply(folder);
		const columns = async () =>
			(
				await sql`select table_name || '.' || column_name as c from information_schema.columns
					where (table_name, column_name) in (('device', 'is_lead'), ('invite', 'lead'), ('score', 'decided_by'), ('conflict', 'resolved_by_device')) order by 1`
			).map((r) => r.c);
		expect(await columns()).toEqual([]);

		const one = async (q: postgres.PendingQuery<postgres.Row[]>) => (await q)[0].id as string;
		const user = await one(sql`insert into app_user (member_no, name) values ('1', 'Ledning Påhittad') returning id`);
		const comp = await one(
			sql`insert into competition (slug, name, start_date, end_date, patrol_code_key) values ('gammal', 'Gammal', '2026-05-15', '2026-05-15', 'k') returning id`
		);
		const station = await one(sql`insert into station (competition_id, sort, name) values (${comp}, 1, 'K1') returning id`);
		const item = await one(sql`insert into score_item (station_id, sort, name, mode, min, max) values (${station}, 1, 'K1', 'RANGE', 0, 20) returning id`);
		const invite = await one(
			sql`insert into invite (competition_id, station_id, role, secret_hash) values (${comp}, ${station}, 'station_volunteer', 'h') returning id`
		);
		const phone = await one(
			sql`insert into device (competition_id, invite_id, role, station_ids, display_name, public_jwk)
				values (${comp}, ${invite}, 'station_volunteer', ${sql.array([station])}::uuid[], 'Anna', '{}') returning id`
		);
		const patrols: string[] = [];
		for (const [n, decision] of [null, 'report', 'hand'].entries()) {
			const patrol = await one(sql`insert into patrol (competition_id, number, name, troop) values (${comp}, ${n}, 'P', 'Testkåren') returning id`);
			patrols.push(patrol);
			await sql`insert into score (competition_id, patrol_id, item_id, points, raw, origin, device_id, decision)
				values (${comp}, ${patrol}, ${item}, 8, '{"value":8,"style":null}', 'device', ${phone}, ${decision})`;
			await sql`insert into report (competition_id, patrol_id, item_id, device_id, points, raw, reported_at)
				values (${comp}, ${patrol}, ${item}, ${phone}, 8, '{"value":8,"style":null}', now())`;
		}
		await sql`insert into conflict (competition_id, patrol_id, station_id) values (${comp}, ${patrols[0]}, ${station})`;
		await sql`insert into conflict (competition_id, patrol_id, station_id, status, resolved_at, resolved_by)
			values (${comp}, ${patrols[1]}, ${station}, 'resolved', now(), ${user})`;
		const tables = ['device', 'invite', 'score', 'report', 'conflict'];
		const dump = async () => Object.fromEntries(await Promise.all(tables.map(async (t) => [t, await sql`select * from ${sql(t)} order by id`] as const)));
		const before = await dump();

		await apply(DRIZZLE);

		expect(await columns()).toHaveLength(4);
		const added: Record<string, object> = {
			device: { is_lead: false },
			invite: { lead: false },
			score: { decided_by: null },
			conflict: { resolved_by_device: null }
		};
		const after = await dump();
		for (const t of tables) expect(after[t].map((r) => ({ ...r }))).toEqual(before[t].map((r) => ({ ...r, ...added[t] })));
		// The previous version of the app still writes to it, and a lead's phone that goes leaves the decision.
		await sql`update conflict set resolved_by_device = ${phone} where resolved_by is null`;
		await sql`delete from device where id = ${phone}`;
		expect(await sql`select 1 from conflict where resolved_by_device is not null`).toHaveLength(0);
		expect(await sql`select 1 from conflict`).toHaveLength(2);
	}, 30_000);
});
