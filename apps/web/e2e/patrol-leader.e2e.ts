/**
 * The patrol leader (#13): chosen among the scouts when registering, perhaps also the contact, through
 * the manage link, in the organiser's form and in an import. All data is invented and removed afterwards.
 *
 * Run (in apps/web): scripts/e2e-dev.sh patrol-leader
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { SLUG, compId, sql } from './field-db.ts';

test.describe.configure({ mode: 'serial' });

const mark = Date.now() % 10000;
const PATROL = `Hermelinerna ${mark}`;
const IMPORTED = [`Tornfalkarna ${mark}`, `Sparvhökarna ${mark}`];
let manage = '';
let number = 0;
let admin: BrowserContext;
let hq: Page;

const removeOurs = async () => sql`delete from patrol where competition_id = ${await compId()} and name in ${sql([PATROL, ...IMPORTED])}`;

test.beforeAll(async ({ browser }) => {
	await sql`update competition set status = 'live', registration_open = true, registration_opens_on = '2026-09-01', registration_closes_on = '2099-05-01',
		max_patrols = null where slug = ${SLUG}`;
	admin = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	hq = await admin.newPage();
	await hq.goto('/login');
	await hq.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await hq.waitForURL(/\/admin/);
});
test.afterAll(async () => {
	await removeOurs();
	await sql`update competition set registration_closes_on = '2027-05-01', max_patrols = 40 where slug = ${SLUG}`;
	await admin?.close();
	await sql.end();
});

/** Where organisers see the contact: the list and its search, the patrol's page and the start list. */
async function contactIs(name: string) {
	await hq.goto(`/admin/${SLUG}/patrols`);
	await hq.waitForLoadState('networkidle');
	await hq.getByLabel('Sök').fill(name);
	await expect(hq.getByRole('row').filter({ hasText: PATROL })).toContainText(name);
	await hq.goto(`/admin/${SLUG}/patrol/${number}`);
	await expect(hq.getByRole('link', { name: `Ring ${name}` })).toBeVisible();
	await hq.goto(`/admin/${SLUG}/print/startlists`);
	await expect(hq.getByRole('row').filter({ hasText: PATROL })).toContainText(name);
	const file = await (await hq.request.get(`/admin/${SLUG}/personuppgifter.json`)).json();
	expect(file.patrols.find((p: { number: number }) => p.number === number).contact.name).toBe(name);
}

test('registration requires a patrol leader, who can be the contact', async ({ page }) => {
	await page.goto(`/t/${SLUG}/anmal`);
	await page.waitForLoadState('networkidle');
	await page.getByLabel('Patrullens namn').fill(PATROL);
	await page.getByLabel('Kår').fill('Ekbackens scoutkår');
	await page.getByRole('radio', { name: /^Upptäckare/ }).check();
	await page.getByRole('button', { name: 'Nästa' }).click();
	for (const [i, [first, last]] of [
		['Alva', 'Ek'],
		['Noah', 'Lind']
	].entries()) {
		await page.getByLabel(`Förnamn scout ${i + 2}`).fill(first); // the first row stays blank
		await page.getByLabel(`Efternamn scout ${i + 2}`).fill(last);
	}
	await page.getByRole('button', { name: 'Nästa' }).click();
	await expect(page.getByText('Välj vem av scouterna som är patrulledare')).toBeVisible();
	await expect(page.getByText('Steg 2 av 3')).toBeVisible();
	await page.getByRole('radio', { name: 'Patrulledare: Alva Ek' }).check();
	await expect(page.getByText('Välj vem av scouterna som är patrulledare')).toHaveCount(0);
	await page.screenshot({ path: 'e2e/screenshots/leader-step2.png', fullPage: true });
	await page.getByRole('button', { name: 'Nästa' }).click();

	const name = page.getByLabel('Namn', { exact: true });
	await expect(name).toBeVisible();
	await page.getByRole('checkbox', { name: 'Samma som patrulledare' }).check();
	await expect(name).toHaveCount(0);
	await expect(page.getByTestId('contact-is-leader')).toHaveText('Alva Ek är kontaktperson.');
	// The contact's phone is still required.
	await page.getByLabel('E-post').fill('alva@example.org');
	await page.getByRole('button', { name: 'Skicka anmälan' }).click();
	await expect(page.getByText('Skriv ett mobilnummer, t.ex. 070-123 45 67')).toBeVisible();
	await page.getByLabel('Mobilnummer').fill('070-123 45 67');
	await page.screenshot({ path: 'e2e/screenshots/leader-step3.png', fullPage: true });
	await page.getByRole('button', { name: 'Skicka anmälan' }).click();
	await expect(page.getByTestId('confirmation')).toContainText('är anmäld!');
	number = Number(await page.getByTestId('patrol-number').textContent());
	manage = new URL((await page.getByTestId('manage-link').getAttribute('href'))!).pathname;
	const [station] = await sql`select id from station where competition_id = ${await compId()} and startable order by sort limit 1`;
	await sql`update patrol set start_station_id = ${station.id} where competition_id = ${await compId()} and number = ${number}`;
	await contactIs('Alva Ek');
});

test('without a patrol leader the server refuses too', async ({ page }) => {
	await page.goto(`/t/${SLUG}/anmal`);
	const trackId = await page.locator('input[name=trackId]').first().getAttribute('value');
	const res = await page.request.post(`/t/${SLUG}/anmal`, {
		form: {
			patrolName: PATROL,
			troop: 'X kår',
			trackId: trackId!,
			firstName: 'Bo',
			lastName: 'Ek',
			contactName: 'Bo Ek',
			contactPhone: '0701234567',
			contactEmail: 'b@example.org'
		},
		headers: { origin: new URL(page.url()).origin, accept: 'application/json', 'x-sveltekit-action': 'true' }
	});
	const body = JSON.stringify(await res.json());
	expect(body).toContain('Välj vem av scouterna som är patrulledare');
	expect(body).not.toContain('manageUrl');
});

test("a new name for the patrol leader is the contact's new name everywhere", async ({ page }) => {
	await page.goto(manage);
	await page.waitForLoadState('networkidle');
	await expect(page.getByRole('checkbox', { name: 'Samma som patrulledare' })).toBeChecked();
	await page.getByLabel('Efternamn scout 1').fill('Eklund');
	await expect(page.getByTestId('contact-is-leader')).toHaveText('Alva Eklund är kontaktperson.');
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	await expect(page.getByTestId('check-contact')).toHaveCount(0);
	await contactIs('Alva Eklund');
});

test('the patrol leader can only leave when another scout takes over, who becomes the contact', async ({ page }) => {
	await page.goto(manage);
	await page.waitForLoadState('networkidle');
	await page.getByRole('button', { name: 'Ta bort scout 1 (Alva)' }).click();
	await expect(page.getByTestId('leader-missing')).toBeVisible();
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('alert')).toHaveText('Välj vem av scouterna som är patrulledare');
	await contactIs('Alva Eklund');

	await page.getByRole('radio', { name: 'Patrulledare: Noah Lind' }).check();
	const notice = page.getByTestId('check-contact');
	await expect(notice).toHaveText(
		'Kontaktpersonen är nu Noah Lind. Mobilnumret och e-postadressen är kvar från den förra kontaktpersonen. Kontrollera att de stämmer.'
	);
	await page.getByLabel('Mobilnummer').fill('070-999 88 77');
	const email = 'Kontaktpersonen är nu Noah Lind. E-postadressen är kvar från den förra kontaktpersonen. Kontrollera att den stämmer.';
	await expect(notice).toHaveText(email);
	await sql`update patrol set contact_member_no = '3900101' where name = ${PATROL}`;
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	await expect(notice).toHaveText(email);
	expect((await sql`select contact_member_no from patrol where name = ${PATROL}`)[0].contact_member_no).toBeNull();
	await page.screenshot({ path: 'e2e/screenshots/leader-manage.png', fullPage: true });
	await contactIs('Noah Lind');
	// A scout added and renamed without reloading in between is one and the same.
	await page.getByRole('button', { name: 'Lägg till scout' }).click();
	await page.getByLabel('Förnamn scout 2').fill('Selma');
	await page.getByLabel('Efternamn scout 2').fill('Berg');
	const save = async () => {
		const done = page.waitForResponse((r) => r.request().method() === 'POST' && r.url().includes('save'));
		await page.getByRole('button', { name: 'Spara ändringar' }).click();
		await done;
		await expect(page.getByRole('button', { name: 'Spara ändringar' })).toBeEnabled();
	};
	const selma = async () =>
		(await sql`select id from member m where first_name like 'Selma%' and patrol_id = (select id from patrol where name = ${PATROL})`)[0]?.id;
	await save();
	await expect(page.locator('input[name=memberId]').nth(1)).toHaveValue(/.{36}/);
	const before = await selma();
	await page.getByLabel('Förnamn scout 2').fill('Selma Lo');
	await save();
	await expect.poll(async () => (await sql`select count(*)::int n from member where first_name = 'Selma Lo'`)[0].n).toBe(1);
	expect(await selma()).toBe(before);
});

test("no longer the same person: the contact's name is asked for again", async ({ page }) => {
	await page.goto(manage);
	await page.waitForLoadState('networkidle');
	await page.getByRole('checkbox', { name: 'Samma som patrulledare' }).uncheck();
	await expect(page.getByLabel('Namn', { exact: true })).toHaveValue('');
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByText('Skriv kontaktpersonens namn')).toBeVisible();
	await page.getByLabel('Namn', { exact: true }).fill('Kim Testsson');
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	await contactIs('Kim Testsson');
});

test("the organiser's form may save without a patrol leader, and shows that one is missing", async () => {
	await hq.goto(`/admin/${SLUG}/patrols/${number}/edit`);
	await hq.waitForLoadState('networkidle');
	await expect(hq.getByTestId('leader-missing')).toHaveCount(0);
	await hq.getByRole('button', { name: 'Ta bort medlem 2' }).click(); // sorted by last name: Berg, Lind
	await expect(hq.getByTestId('leader-missing')).toContainText('Patrulledare saknas');
	await hq.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(hq).toHaveURL(new RegExp(`saved=${number}`));
	await hq.goto(`/admin/${SLUG}/patrols/${number}/edit`);
	await hq.waitForLoadState('networkidle');
	await expect(hq.getByTestId('leader-missing')).toBeVisible();
	await hq.screenshot({ path: 'e2e/screenshots/leader-admin-missing.png', fullPage: true });
	await hq.getByRole('radio', { name: 'Patrulledare: Selma Lo Berg' }).check();
	await hq.getByRole('checkbox', { name: 'Samma som patrulledare' }).check();
	await expect(hq.locator('#contactName')).toHaveCount(0);
	await hq.screenshot({ path: 'e2e/screenshots/leader-admin.png', fullPage: true });
	await hq.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(hq).toHaveURL(new RegExp(`saved=${number}`));
	await contactIs('Selma Lo Berg');
});

test('import: the review step says who leads, when the column is missing and when it does not match', async () => {
	const review = async (header: string, rows: string[]) => {
		await hq.goto(`/admin/${SLUG}/import`);
		await hq.waitForLoadState('networkidle');
		await hq
			.locator('input[type=file]')
			.setInputFiles({ name: 'patruller.csv', mimeType: 'text/csv', buffer: Buffer.from([header, ...rows].join('\n'), 'utf-8') });
		await hq.getByRole('button', { name: 'Granska', exact: true }).click();
	};
	const commit = async () => {
		await hq.getByRole('button', { name: /^Importera 2 patruller/ }).click();
		await expect(hq.getByText('2 patruller importerade.')).toBeVisible();
	};
	const row = (name: string) => hq.getByRole('row').filter({ hasText: name });
	const notice = hq.getByTestId('import-leaders');
	const [a, b] = IMPORTED;

	await review('Patrullnamn;Kår;Patrulledare;Medlemmar', [
		`${a};Testkåren;Bo Påhittad;"Alva Påhittad\nBo Påhittad"`,
		`${b};Testkåren;Okänd Person;"Cleo Påhittad"`
	]);
	await expect(row(a)).toContainText('Bo Påhittad');
	await expect(row(b)).toContainText('Saknas');
	await expect(notice).toContainText(`Patrulledaren i filen hittades inte bland medlemmarna: ${b}`);
	await hq.screenshot({ path: 'e2e/screenshots/leader-import.png', fullPage: true });
	await commit();

	await review('Patrullnamn;Kår;Medlemmar', [`${a};Testkåren;"Alva Påhittad\nBo Påhittad"`, `${b};Testkåren;"Cleo Påhittad"`]);
	await expect(notice).toContainText('Filen har ingen kolumn för patrulledare');
	await expect(notice).toContainText('1 patrull importeras utan patrulledare');
	await expect(row(a)).toContainText('Bo Påhittad (behålls)');
	await commit();

	// A row without members keeps them, and another contact doesn't keep the former one's member number.
	await sql`update patrol set contact_name = 'Kim Testsson', contact_member_no = '3900101' where name = ${a}`;
	await review('Patrullnamn;Kår;Kontaktperson;Medlemmar', [`${a};Testkåren;Lo Testsson;`, `${b};Testkåren;;"Cleo Påhittad"`]);
	await expect(row(a).getByRole('cell', { name: 'Behålls', exact: true })).toHaveCount(2); // class and members
	await expect(row(a)).toContainText('Bo Påhittad (behålls)');
	await expect(hq.getByText('tas den förra kontaktpersonens medlemsnummer bort')).toBeVisible();
	await hq.screenshot({ path: 'e2e/screenshots/leader-import-kept.png', fullPage: true });
	await commit();
	await expect(hq.getByText('0 nya, 2 uppdaterade, 3 scouter.')).toBeVisible();
	expect((await sql`select contact_name, contact_member_no from patrol where name = ${a}`)[0]).toEqual({
		contact_name: 'Lo Testsson',
		contact_member_no: null
	});

	// The contact is the leader, and the file's members don't have them.
	await sql`update patrol set contact_is_leader = true, contact_name = null where name = ${a}`;
	await review('Patrullnamn;Kår;Medlemmar', [`${a};Testkåren;"Alva Påhittad"`, `${b};Testkåren;"Cleo Påhittad"`]);
	await expect(notice).toContainText(`Dagens patrulledare finns inte med i filens medlemslista: ${a}.`);
	await expect(hq.getByTestId('import-contact-gone')).toContainText(`Kontaktpersonens namn försvinner för ${a}`);
	await expect(row(a).getByText('Saknas')).toHaveCount(2); // leader and contact
	await hq.screenshot({ path: 'e2e/screenshots/leader-import-contact.png', fullPage: true });
	const leaders =
		await sql`select p.name, m.first_name from patrol p left join member m on m.patrol_id = p.id and m.is_leader where p.name in ${sql(IMPORTED)} order by p.name desc`;
	expect(leaders.map((l) => [l.name, l.first_name])).toEqual([
		[a, 'Bo'],
		[b, null]
	]);
});
