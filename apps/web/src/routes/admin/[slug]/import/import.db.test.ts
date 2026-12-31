/**
 * Integration test against the dev/CI database: importing a file again (from the file's text to the
 * saved patrols, without a browser). All data is invented and removed afterwards.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildImport, guessColumns, parseCsv } from '@scouttavling/domain';
import { databaseReady, databaseUrl } from '#lib/server/testing/dbTestEnv.ts';
import { fieldsInFile, payloadRow } from './validate.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('import (database)', async () => {
	const { db, schema } = await import('#lib/server/db/index.ts');
	const { asc, eq, inArray } = await import('drizzle-orm');
	const { randomBytes } = await import('node:crypto');
	const { loadPatrols } = await import('#lib/server/prep.ts');
	const { actions } = await import('./+page.server.ts');

	const run = randomBytes(4).toString('hex');
	const comps: string[] = [];
	let userId = '';
	let comp: typeof schema.competition.$inferSelect;

	beforeEach(async () => {
		if (!userId) {
			const [u] = await db
				.insert(schema.appUser)
				.values({ memberNo: `t-imp-${run}`, name: 'Ägare Påhittad' })
				.returning();
			userId = u.id;
		}
		[comp] = await db
			.insert(schema.competition)
			.values({ slug: `import-${run}-${comps.length}`, name: 'Importtest', startDate: '2099-05-15', endDate: '2099-05-15', patrolCodeKey: 'k' })
			.returning();
		comps.push(comp.id);
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId, role: 'owner' });
		await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 });
	});
	afterAll(async () => {
		if (comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, comps));
		if (userId) await db.delete(schema.appUser).where(eq(schema.appUser.id, userId));
	});

	/** Reads the CSV as the page does and commits it. */
	async function importCsv(csv: string) {
		const table = parseCsv(csv);
		const columns = guessColumns(table);
		const rows = buildImport(table, columns, ['Spårare']).rows.map((r) => payloadRow(r, fieldsInFile(columns)));
		const url = `http://localhost/admin/${comp.slug}/import`;
		const res = await actions.commit({
			params: { slug: comp.slug },
			request: new Request(url, { method: 'POST', body: new URLSearchParams({ payload: JSON.stringify({ rows, createTracks: [] }) }) }),
			locals: { user: { id: userId, name: 'Ägare', siteAdmin: false } }
			// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the parts of the event the action uses
		} as any);
		if (!('done' in res)) throw new Error(JSON.stringify(res));
		return res.done;
	}
	const patrols = () => db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id)).orderBy(asc(schema.patrol.number));
	const members = () =>
		db
			.select({ id: schema.member.id, patrolId: schema.member.patrolId, firstName: schema.member.firstName, troopText: schema.member.troopText })
			.from(schema.member)
			.innerJoin(schema.patrol, eq(schema.patrol.id, schema.member.patrolId))
			.where(eq(schema.patrol.competitionId, comp.id))
			.orderBy(asc(schema.member.firstName));

	const FILE = [
		'Patrullnamn;Klass;Kår;Kontaktperson;Mobil;E-post;Medlemsnummer;Betald;Medlemmar',
		'Ekorrarna;Spårare;Testkåren;Kim Testsson;070-123 45 67;kim@example.org;3900101;Ja;"Alva Påhittad, Testkåren\nBo Påhittad"',
		'Vargarna;Spårare;Testkåren;Lo Låtsas;070-765 43 21;lo@example.org;3900102;Nej;"Cleo Påhittad"'
	].join('\n');

	it('the same file twice changes nothing: no duplicates, same numbers, same members', async () => {
		expect(await importCsv(FILE)).toEqual({ imported: 2, created: 2, updated: 0, linked: 2, members: 3 });
		const [before, scouts] = [await patrols(), await members()];
		expect(before.map((p) => p.number)).toEqual([101, 102]);
		expect(await importCsv(FILE)).toEqual({ imported: 2, created: 0, updated: 2, linked: 2, members: 3 });
		expect(await patrols()).toEqual(before);
		expect(await members()).toEqual(scouts);
	});

	it('the same file twice at the same moment makes each patrol once', async () => {
		await Promise.all([importCsv(FILE), importCsv(FILE)]);
		expect((await patrols()).map((p) => p.name)).toEqual(['Ekorrarna', 'Vargarna']);
	});

	it('a column that is there but empty clears the value (not class)', async () => {
		await importCsv(FILE);
		const [before] = await patrols();
		await importCsv('Patrullnamn;Klass;Kår;Kontaktperson;Mobil;E-post;Medlemsnummer;Betald;Medlemmar\nEkorrarna;;;;;;;;');
		const [after] = await patrols();
		expect(after).toEqual({
			...before,
			troop: '',
			contactName: null,
			contactPhone: null,
			contactEmail: null,
			contactMemberNo: null,
			paid: false,
			paidAt: null
		});
		expect((await members()).map((m) => m.firstName)).toEqual(['Cleo']);
	});

	it('a file without a column for something leaves that as it is on patrols that exist', async () => {
		await importCsv(FILE);
		const [before, scouts] = [await patrols(), await members()];
		expect(await importCsv('Patrullnamn\nEkorrarna\nVargarna')).toMatchObject({ created: 0, updated: 2, members: 3 });
		expect(await patrols()).toEqual(before);
		expect(await members()).toEqual(scouts);
	});

	it('and changes only what it has columns for', async () => {
		await importCsv(FILE);
		const [before, scouts] = [await patrols(), await members()];
		await importCsv('Patrullnamn;Mobil\nEkorrarna;070-999 88 77');
		expect(await patrols()).toEqual([{ ...before[0], contactPhone: '070-999 88 77' }, before[1]]);
		await importCsv('Patrullnamn;Medlemmar\nVargarna;"Cleo Påhittad\nDan Påhittad"');
		expect(await patrols()).toEqual([{ ...before[0], contactPhone: '070-999 88 77' }, before[1]]);
		expect((await members()).map((m) => m.firstName)).toEqual(['Alva', 'Bo', 'Cleo', 'Dan']);
		expect((await members()).slice(0, 3)).toEqual(scouts);
	});

	describe('the patrol leader', () => {
		const leaders = async () => (await loadPatrols(comp.id)).map((p) => p.leaderName);
		const file = (leaders: [string, string]) =>
			[
				'Patrullnamn;Kår;Patrulledare;Medlemmar',
				`Ekorrarna;Testkåren;${leaders[0]};"Alva Påhittad, Testkåren\nBo Påhittad"`,
				`Vargarna;Testkåren;${leaders[1]};"Cleo Påhittad"`
			].join('\n');

		it('comes from the column when it names a member; without a match the patrol is imported all the same', async () => {
			expect(await importCsv(file(['bo påhittad, 2012', 'Okänd Person']))).toMatchObject({ created: 2, members: 3 });
			expect(await leaders()).toEqual(['Bo Påhittad', null]);
		});

		it('the same file twice keeps the leader and creates no duplicates', async () => {
			await importCsv(file(['Bo Påhittad', '']));
			const [before, scouts] = [await patrols(), await members()];
			expect(await importCsv(file(['Bo Påhittad', '']))).toMatchObject({ created: 0, updated: 2 });
			expect(await patrols()).toEqual(before);
			expect(await members()).toEqual(scouts);
			expect(await leaders()).toEqual(['Bo Påhittad', null]);
		});

		it('one chosen in the app is kept without the column, with an empty cell and without a match, and is still the contact', async () => {
			await importCsv(FILE);
			const [p] = await patrols();
			await db
				.update(schema.member)
				.set({ isLeader: true })
				.where(eq(schema.member.id, (await members())[0].id));
			await db.update(schema.patrol).set({ contactIsLeader: true, contactName: null }).where(eq(schema.patrol.id, p.id));
			for (const csv of [
				file(['', '']),
				file(['Okänd Person', '']),
				'Patrullnamn;Kår\nEkorrarna;Testkåren',
				'Patrullnamn;Kår;Kontaktperson\nEkorrarna;Testkåren;'
			]) {
				expect(await importCsv(csv)).toMatchObject({ created: 0 });
				expect((await loadPatrols(comp.id))[0]).toMatchObject({ leaderName: 'Alva Påhittad', contactName: 'Alva Påhittad', contactIsLeader: true });
			}
			// The column alone is enough: the members are already here.
			await importCsv('Patrullnamn;Kår;Patrulledare\nEkorrarna;Testkåren;Bo Påhittad');
			expect((await loadPatrols(comp.id))[0]).toMatchObject({ leaderName: 'Bo Påhittad', contactName: 'Bo Påhittad' });
		});
	});

	it('a new patrol from a file with only names gets the usual empty values', async () => {
		expect(await importCsv('Patrullnamn\nNykomlingarna')).toEqual({ imported: 1, created: 1, updated: 0, linked: 0, members: 0 });
		expect((await patrols())[0]).toMatchObject({ number: 101, troop: '', trackId: null, contactName: null, contactPhone: null, paid: false });
	});
});
