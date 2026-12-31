/**
 * Removed patrols and members (#31): undo right after a removal, "Borttagna" with restore and permanent
 * deletion, the patrol's form, and what a contact sees through the manage, follow and pass links. The
 * contact and one organiser use a phone. All data is invented and removed afterwards.
 *
 * Run (in apps/web): scripts/e2e-dev.sh removed
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { patrolCodeUrl } from '@scouttavling/domain';
import { SLUG, compId, sql } from './field-db.ts';
import { login } from './support.ts';

test.describe.configure({ mode: 'serial' });

const PATROL = `Igelkottarna ${Date.now() % 10000}`;
const REMOVED = /Patrullen är borttagen/;
const ADMIN = `/admin/${SLUG}`;
let number = 0;
let id = '';
let manage = '';
let follow = '';
let pass = '';
let owner: BrowserContext;
let hq: Page;

const shot = (page: Page, name: string) => page.screenshot({ path: `e2e/screenshots/removed-${name}.png`, fullPage: true });
const roleOfAnna = async (role: string | null) => {
	// She has no account until she signs in for the first time.
	const [anna] =
		await sql`insert into app_user (member_no, name) values ('3000002', 'Anna Berg') on conflict (member_no) do update set name = excluded.name returning id`;
	await sql`delete from competition_member where competition_id = ${await compId()} and user_id = ${anna.id}`;
	if (role) await sql`insert into competition_member (competition_id, user_id, role) values (${await compId()}, ${anna.id}, ${role})`;
};

test.beforeAll(async ({ browser }: { browser: Browser }) => {
	await sql`update competition set status = 'live', registration_open = true, registration_opens_on = '2026-09-01', registration_closes_on = '2099-05-01',
		max_patrols = null, follow_enabled = true where slug = ${SLUG}`;
	owner = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	hq = await owner.newPage();
	await login(hq);
});
test.afterAll(async () => {
	await sql`delete from patrol where competition_id = ${await compId()} and name = ${PATROL}`;
	await sql`delete from retired_patrol_number where competition_id = ${await compId()}`;
	await sql`update competition set registration_closes_on = '2027-05-01', max_patrols = 40 where slug = ${SLUG}`;
	await roleOfAnna(null);
	await owner?.close();
	await sql.end();
});

const open = async (page: Page, path: string) => {
	await page.goto(path);
	await page.waitForLoadState('networkidle');
};
async function removePatrol(page: Page) {
	await open(page, `${ADMIN}/patrols/${number}/edit`);
	await page.getByRole('button', { name: 'Ta bort patrull…' }).click();
	await page.getByRole('button', { name: `Ja, ta bort ${PATROL}` }).click();
	await expect(page.getByTestId('undo')).toContainText(`Patrull ${number} ${PATROL} är borttagen.`);
}
const members = async () =>
	(await sql`select first_name from member where patrol_id = ${id} and removed_at is null order by first_name`).map((m) => m.first_name);
/** Nothing sticks out sideways, so nobody has to scroll to find a button. */
const fits = async (page: Page) => expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBe(0);
const inList = (page: Page) => page.getByRole('row').filter({ hasText: PATROL });

test('a contact registers a patrol, which gets points', async ({ page }) => {
	await open(page, `/t/${SLUG}/anmal`);
	await page.getByLabel('Patrullens namn').fill(PATROL);
	await page.getByLabel('Kår').fill('Ekbackens scoutkår');
	await page.getByRole('radio', { name: /^Upptäckare/ }).check();
	await page.getByRole('button', { name: 'Nästa' }).click();
	for (const [i, [first, last]] of [
		['Alva', 'Ek'],
		['Noah', 'Lind'],
		['Selma', 'Berg']
	].entries()) {
		if (await page.getByLabel(`Förnamn scout ${i + 1}`).isHidden()) await page.getByRole('button', { name: 'Lägg till scout' }).click();
		await page.getByLabel(`Förnamn scout ${i + 1}`).fill(first);
		await page.getByLabel(`Efternamn scout ${i + 1}`).fill(last);
	}
	await page.getByRole('radio', { name: 'Patrulledare: Alva Ek' }).check();
	await page.getByRole('button', { name: 'Nästa' }).click();
	await page.getByRole('checkbox', { name: 'Samma som patrulledare' }).check();
	await page.getByLabel('E-post').fill('alva@example.org');
	await page.getByLabel('Mobilnummer').fill('070-123 45 67');
	await page.getByRole('button', { name: 'Skicka anmälan' }).click();
	await expect(page.getByTestId('confirmation')).toContainText('är anmäld!');
	number = Number(await page.getByTestId('patrol-number').textContent());
	manage = new URL((await page.getByTestId('manage-link').getAttribute('href'))!).pathname;
	await open(page, manage);
	follow = new URL((await page.content()).match(/https?:\/\/[^"<\s]*\/folj\/[\w-]+/)![0]).pathname;
	const [comp] = await sql`select id, patrol_code_key key from competition where slug = ${SLUG}`;
	pass = new URL(await patrolCodeUrl('http://localhost', comp.key, SLUG, number)).pathname;
	id = (await sql`select id from patrol where competition_id = ${comp.id} and number = ${number}`)[0].id;
	const [item] =
		await sql`select i.id from score_item i join station s on s.id = i.station_id where s.competition_id = ${comp.id} and i.mode = 'RANGE' order by s.sort limit 1`;
	await sql`insert into score (competition_id, patrol_id, item_id, raw, points, origin) values (${comp.id}, ${id}, ${item.id}, ${sql.json({ value: 7, style: null })}, 7, 'admin')`;
});

test('"Ångra" right after a removal brings the patrol back, with its points', async () => {
	await open(hq, `${ADMIN}/patrols/${number}/edit`);
	await expect(hq.getByText('Ändra hellre status till Återbud')).toBeVisible();
	await expect(hq.getByText('med 1 registrerad poäng')).toBeVisible();
	await expect(hq.getByTestId('kept-until')).toContainText('tills en ägare tar bort tävlingens personuppgifter');
	await shot(hq, 'form');
	await removePatrol(hq);
	await expect(inList(hq)).toHaveCount(0);
	await shot(hq, 'undo');
	await hq.getByRole('button', { name: 'Ångra' }).click();
	await expect(hq.getByTestId('removal-answer')).toContainText(`Patrull ${number} ${PATROL} är återställd`);
	await expect(hq.getByTestId('removal-answer')).toBeFocused();
	await expect(inList(hq)).toHaveCount(1);
	expect((await sql`select points from score where patrol_id = ${id}`).map((s) => s.points)).toEqual([7]);
	await hq.reload();
	await expect(hq.getByTestId('undo')).toHaveCount(0);
});

test("a removed patrol's links say so without its name, and work again after a restore", async ({ page }) => {
	await open(page, manage);
	await page.getByLabel('Mobilnummer').fill('070-999 88 77');
	const watching = await page.context().newPage();
	await open(watching, follow);
	await expect(watching.getByText(PATROL).first()).toBeVisible();
	await removePatrol(hq);

	// Saving a page that was open, and one that asks for news by itself.
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('heading', { name: REMOVED })).toBeVisible();
	await expect(page.getByText('Länken fungerar igen om patrullen återställs.')).toBeVisible();
	await expect(watching.getByRole('heading', { name: REMOVED })).toBeVisible({ timeout: 20_000 });
	for (const p of [page, watching]) {
		await expect(p).toHaveTitle(REMOVED);
		await expect(p.locator('body')).not.toContainText(PATROL);
	}
	await shot(page, 'manage-phone');
	for (const [path, status] of [
		[manage, 410],
		[follow, 410],
		[pass, 200]
	] as const) {
		const res = await page.request.get(path);
		expect(res.status(), path).toBe(status);
		expect(res.headers()['cache-control'], path).toContain('no-store');
		const html = await res.text();
		expect(html, path).toMatch(REMOVED);
		expect(html, path).toMatch(/Kontakta arrangören/);
		expect(html, path).not.toMatch(new RegExp(`${PATROL}|Alva|Noah|Selma|Ekbacken`));
		await page.goto(path);
		await fits(page);
	}
	await shot(page, 'pass-phone');

	await open(hq, `${ADMIN}/patrols`);
	await hq.getByRole('link', { name: 'Borttagna' }).click();
	const item = hq.getByRole('article', { name: `Patrull ${number} ${PATROL}` });
	await expect(item).toContainText(/Borttagen .* av Bengt Ellison/);
	await item.getByText('3 medlemmar', { exact: true }).click();
	await expect(item).toContainText('Alva Ek (patrulledare)');
	await shot(hq, 'list');
	await item.getByRole('button', { name: /^Återställ/ }).click();
	await expect(hq.getByTestId('removal-answer')).toContainText('är återställd');
	await expect(hq.getByText('Inga borttagna patruller.')).toBeVisible();
	await open(page, manage);
	await expect(page.getByRole('heading', { name: PATROL })).toBeVisible();
	expect((await sql`select contact_phone from patrol where id = ${id}`)[0].contact_phone).toBe('070-123 45 67');
	await watching.reload();
	await expect(watching.getByText(PATROL).first()).toBeVisible();
	await page.goto(pass);
	await expect(page.getByRole('heading', { name: PATROL })).toBeVisible();
	await watching.close();
});

test('a scout the contact removes can be restored by an organiser, in the form that is open', async ({ page }) => {
	await open(page, manage);
	await expect(page.getByTestId('kept-until')).toContainText('sparas tills en av tävlingens ägare raderar alla personuppgifter');
	await expect(page.getByTestId('kept-until')).toContainText('Blev det fel, eller vill du att de raderas tidigare? Kontakta arrangören.');
	await shot(page, 'manage-kept-phone');
	await fits(page);
	await page.getByRole('button', { name: /Ta bort scout \d \(Noah\)/ }).click();
	await page.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(page.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	expect(await members()).toEqual(['Alva', 'Selma']);

	await open(hq, `${ADMIN}/patrols/${number}/edit`);
	const gone = hq.getByRole('region', { name: 'Borttagna medlemmar' });
	await expect(gone).toContainText(/Noah Lind Borttagen .* via patrullens länk/);
	await shot(hq, 'form-member');
	await hq.getByLabel('Kår', { exact: true }).first().fill('Nya kåren');
	await gone.getByRole('button', { name: 'Återställ Noah Lind' }).click();
	await expect(hq.getByTestId('removal-answer')).toContainText('Noah Lind är återställd');
	await expect(gone).toHaveCount(0);
	// What was typed is still there, and saving does not remove the scout again.
	await expect(hq.getByLabel('Kår', { exact: true }).first()).toHaveValue('Nya kåren');
	await expect(hq.locator('input[name=memberFirst]')).toHaveCount(3);
	await hq.getByRole('button', { name: 'Spara ändringar' }).click();
	await expect(hq).toHaveURL(new RegExp(`saved=${number}$`));
	await expect(hq.getByTestId('undo')).toHaveCount(0);
	expect(await members()).toEqual(['Alva', 'Noah', 'Selma']);
	expect((await sql`select troop from patrol where id = ${id}`)[0].troop).toBe('Nya kåren');
});

test('members removed in the form are undone together', async () => {
	await open(hq, `${ADMIN}/patrols/${number}/edit`); // sorted by last name: Berg, Ek, Lind
	await hq.getByRole('button', { name: 'Ta bort medlem 3' }).click();
	await hq.getByRole('button', { name: 'Ta bort medlem 1' }).click();
	await hq.getByRole('button', { name: 'Spara ändringar' }).click();
	const undo = hq.getByTestId('undo');
	await expect(undo).toContainText(/(Selma Berg och Noah Lind|Noah Lind och Selma Berg) är borttagna från patrull/);
	expect(await members()).toEqual(['Alva']);
	await undo.getByRole('button', { name: 'Ångra' }).click();
	await expect(hq.getByTestId('removal-answer')).toContainText('är återställda');
	expect(await members()).toEqual(['Alva', 'Noah', 'Selma']);
});

test('an organiser on a phone: a full competition is a warning, and nothing can be deleted permanently', async ({ browser }) => {
	await roleOfAnna('organiser');
	const phone = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const page = await phone.newPage();
	await login(page, 'Anna');
	await removePatrol(page);
	await fits(page);
	await shot(page, 'undo-phone');
	const [{ n }] = await sql`select count(*)::int n from patrol where competition_id = ${await compId()} and removed_at is null and status <> 'resigned'`;
	await sql`update competition set max_patrols = ${n} where slug = ${SLUG}`;
	await open(page, `${ADMIN}/live/paper`);
	await page.getByLabel('Patrullnummer').fill(String(number));
	await page.getByRole('button', { name: 'Öppna patrull' }).click();
	await expect(page.getByRole('alert')).toHaveText(`Patrull ${number} är borttagen. Den kan återställas under Borttagna.`);
	await page.getByRole('alert').getByRole('link', { name: 'Borttagna' }).click();
	await expect(page.getByText('Bara tävlingens ägare kan radera permanent.')).toBeVisible();
	await expect(page.getByRole('button', { name: /permanent/ })).toHaveCount(0);
	const direct = await page.request.post(`${ADMIN}/patrols/removed?/deletePatrol`, {
		form: { id },
		headers: { origin: new URL(page.url()).origin, accept: 'application/json', 'x-sveltekit-action': 'true' }
	});
	expect(direct.status()).toBe(403);
	expect(await direct.json()).toMatchObject({ type: 'error' });
	await page.getByRole('button', { name: `Återställ patrull ${number} ${PATROL}` }).click();
	const answer = page.getByTestId('removal-answer');
	await expect(answer).toContainText('Tävlingen är full');
	await fits(page);
	await shot(page, 'full-phone');
	await answer.getByRole('button', { name: 'Återställ ändå' }).click();
	await expect(answer).toContainText('fler patruller än gränsen');
	await expect(page.getByText('Inga borttagna patruller.')).toBeVisible();
	await sql`update competition set max_patrols = null where slug = ${SLUG}`;
	await phone.close();
});

test('competition management without an organiser role, and people who are not signed in, do not get to Borttagna', async ({ browser, page }) => {
	await roleOfAnna('hq');
	const other = await browser.newContext();
	const anna = await other.newPage();
	await login(anna, 'Anna');
	expect((await anna.request.get(`${ADMIN}/patrols/removed`)).status()).toBe(403);
	await open(anna, `${ADMIN}/patrols`);
	await expect(anna.getByRole('link', { name: 'Borttagna' })).toHaveCount(0);
	await open(anna, `${ADMIN}/patrols/${number}/edit`);
	await expect(anna.getByRole('button', { name: 'Ta bort patrull…' })).toHaveCount(0);
	await other.close();
	await page.goto(`${ADMIN}/patrols/removed`);
	await expect(page).toHaveURL(/\/login/);
});

test('an owner deletes a member and then the patrol permanently', async ({ page }) => {
	await removePatrol(hq);
	await open(hq, `${ADMIN}/patrols/removed`);
	await expect(hq.getByTestId('kept-until')).toContainText('Använd Radera permanent');
	const item = hq.getByRole('article', { name: `Patrull ${number} ${PATROL}` });
	await item.getByText('3 medlemmar', { exact: true }).click();
	await item.getByRole('button', { name: 'Radera Selma Berg permanent' }).click();
	await expect(item.getByRole('group', { name: 'Radera Selma Berg permanent' })).toContainText('Det går inte att ångra.');
	await item.getByRole('button', { name: 'Ja, radera permanent' }).click();
	await expect(hq.getByTestId('removal-answer')).toHaveText('Medlemmen är raderad permanent.');
	expect(await sql`select id from member where patrol_id = ${id}`).toHaveLength(2);

	await item.getByRole('button', { name: `Radera patrull ${number} ${PATROL} permanent` }).click();
	const confirm = item.getByRole('group', { name: `Radera patrull ${number} ${PATROL} permanent` });
	await expect(confirm).toContainText('raderas med 2 medlemmar, kontaktpersonens uppgifter, 1 registrerad poäng och 0 rapporter');
	await expect(confirm.getByRole('button', { name: 'Avbryt' })).toBeFocused();
	await shot(hq, 'delete');
	await confirm.getByRole('button', { name: 'Ja, radera permanent' }).click();
	await expect(hq.getByTestId('removal-answer')).toHaveText('Patrullen är raderad permanent.');
	expect(await sql`select id from patrol where id = ${id}`).toHaveLength(0);
	expect((await page.request.get(manage)).status()).toBe(404);
	await open(hq, `${ADMIN}/settings`);
	await expect(hq.getByTestId('audit-row').filter({ hasText: 'Raderade en borttagen patrull permanent: 2 medlemmar, 1 poäng, 0 rapporter' })).toHaveCount(1);
	await open(hq, `${ADMIN}/patrols/new`);
	await expect(hq.getByLabel('Nummer', { exact: true })).toHaveValue(String(number + 1));
});
