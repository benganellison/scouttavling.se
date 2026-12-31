/**
 * A patrol is removed and restored while phones have it: without coverage, in the middle of a report, in a
 * conflict, and at the start & finish desk. An organiser removes it on the patrol's page.
 * Run: (in apps/web) PORT=5203 scripts/dev-server.sh start && npx playwright test -c e2e/removed-phones.config.ts
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import { SLUG, clearScores, compId, createInvite, patrolId, scoresFor, sql, statusOf } from './field-db.ts';
import { join, pickByNumber, scoreK6 } from './field-phone.ts';
import { login } from './support.ts';

test.describe.configure({ mode: 'serial' });

const STATION = 'Första hjälpen';
const [OFFLINE, OPEN, CONFLICT, LATE, DESK, OTHER] = [141, 128, 136, 133, 108, 119];
const PATROLS = [OFFLINE, OPEN, CONFLICT, LATE, OTHER];

let hq: Page;
let anna: Page;

const shot = (p: Page, name: string) => p.screenshot({ path: `e2e/screenshots/removed-${name}.png` });
const phone = async (browser: Browser, name: string, lead = false) => {
	const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
	await join(p, await createInvite(STATION, lead), name);
	await expect(p.getByTestId('sync-pill')).toContainText('Synkad');
	return p;
};
const notice = (p: Page) => p.getByTestId('removed-notice');
const banner = (p: Page) => p.getByTestId('conflict-banner');
const home = (p: Page) => p.getByRole('link', { name: 'Kontroll', exact: true }).click();
const log = (p: Page) => p.getByRole('link', { name: 'Logg', exact: true }).click();
const leaveSaved = async (p: Page) => {
	await p.getByRole('link', { name: 'Skanna nästa patrull' }).click();
	await p.getByRole('link', { name: 'Stäng' }).click();
};
const report = async (p: Page, nr: number, points: number) => {
	await scoreK6(p, nr, points, 2);
	await leaveSaved(p);
};
const openScore = async (p: Page, nr: number) => {
	await pickByNumber(p, nr);
	await p.getByRole('button', { name: /sätt poäng|Ändra poäng|Rapportera ändå/ }).click();
	await expect(p.getByRole('button', { name: '17', exact: true })).toBeVisible();
};
/** Before going offline: the dev server serves route chunks lazily (a build precaches them). */
const visitPages = async (p: Page) => {
	await openScore(p, OTHER);
	await p.getByRole('link', { name: 'Tillbaka' }).click();
	await p.getByRole('link', { name: 'Stäng' }).click();
	await log(p);
	await home(p);
};
const offline = (p: Page) => p.context().setOffline(true);
const online = async (p: Page) => {
	await p.context().setOffline(false);
	await p.evaluate(() => dispatchEvent(new Event('online')));
};
/** Is the patrol among those the number pad finds? */
const inList = async (p: Page, nr: number) => {
	await p.goto(`/f/${SLUG}/scan`);
	await p.getByRole('tab', { name: 'Nummer' }).click();
	for (const d of String(nr)) await p.getByRole('button', { name: d, exact: true }).click();
	const found = p.getByRole('button', { name: new RegExp(`^${nr}`) });
	await expect(found.or(p.getByText(`Ingen patrull med nummer ${nr}`))).toBeVisible();
	return (await found.count()) > 0;
};
const active = async (nr: number) => (await scoresFor(nr, STATION)).filter((s) => s.state === 'active').map((s) => s.points);
const noSideways = async (p: Page) => expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
const row = async (p: Page, nr: number) => p.locator(`[data-patrol="${await patrolId(nr)}"]`);

async function remove(nr: number) {
	await hq.goto(`/admin/${SLUG}/patrols/${nr}/edit`);
	const yes = hq.getByRole('button', { name: /^Ja, ta bort/ });
	// The first click can come before the page has started, on a slow machine.
	await expect(async () => {
		if (!(await yes.isVisible())) await hq.getByRole('button', { name: 'Ta bort patrull…' }).click();
		await expect(yes).toBeVisible({ timeout: 2_000 });
	}).toPass();
	await yes.click();
	await expect.poll(async () => (await sql`select removed_at from patrol where id = ${await patrolId(nr)}`)[0].removed_at).not.toBeNull();
}
/** What restorePatrol (lib/server/patrols.ts) writes. That it is right is tested there: this is about the phones. */
async function restore(nr: number) {
	const id = await patrolId(nr);
	const cid = await compId();
	await sql.begin(async (tx) => {
		await tx`update patrol set removed_at = null, removed_by = null, removed_via = null where id = ${id}`;
		const [{ seq }] = await tx`insert into change_log (competition_id, kind, entity_id) values (${cid}, 'patrol', ${id}) returning seq`;
		await tx`select pg_notify('changes', ${JSON.stringify({ c: cid, k: 'patrol', s: Number(seq) })})`;
	});
}

test.beforeAll(async ({ browser }) => {
	test.setTimeout(180_000);
	await clearScores(PATROLS, STATION);
	await sql`delete from conflict where competition_id = ${await compId()}`;
	hq = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
	await login(hq);
	anna = await phone(browser, 'Anna Utantäckning');
});
test.afterAll(async () => {
	await sql`update competition set status = 'live' where slug = ${SLUG}`;
	await sql`update patrol set removed_at = null, removed_by = null, removed_via = null where competition_id = ${await compId()}`;
	for (const p of [anna, hq]) await p?.context().close();
	await sql.end();
});

test('a phone without coverage reports a patrol that is removed meanwhile: it is told, and all is back after the restore', async () => {
	test.setTimeout(240_000);
	await visitPages(anna);
	await offline(anna);
	await report(anna, OFFLINE, 17);
	await expect(anna.getByTestId('sync-pill')).toContainText('1 väntar');
	await remove(OFFLINE);
	await expect(notice(anna)).toBeEmpty();

	await online(anna);
	await expect(notice(anna)).toContainText(`Patrull ${OFFLINE} är borttagen ur tävlingen. Din rapport är sparad. Kontakta tävlingsledningen om det är fel.`, {
		timeout: 30_000
	});
	await expect(anna.getByTestId('sync-pill')).toContainText('Synkad');
	await noSideways(anna);
	await shot(anna, 'notice');
	// The score is stored with the removed patrol.
	expect(await active(OFFLINE)).toEqual([17]);
	await log(anna);
	await expect(await row(anna, OFFLINE)).toHaveCount(0);
	await expect(anna.getByTestId('gone-reports')).toHaveCount(0);
	expect(await inList(anna, OFFLINE)).toBe(false);
	await anna.goto(`/f/${SLUG}/score/${OFFLINE}`);
	await expect(anna.getByRole('heading', { name: `Patrull ${OFFLINE} finns inte` })).toBeVisible();
	await anna.goto(`/f/${SLUG}`);
	await expect(notice(anna)).toContainText(`Patrull ${OFFLINE} är borttagen`); // also after a reload

	await restore(OFFLINE);
	await expect(notice(anna)).toBeEmpty({ timeout: 30_000 });
	await log(anna);
	await expect(await row(anna, OFFLINE)).toContainText('17 + 2');
	await expect(anna.getByTestId(`sync-${OFFLINE}`)).toHaveAttribute('data-sync', 'synced');
	expect(await inList(anna, OFFLINE)).toBe(true);
	await anna.goto(`/f/${SLUG}`);
});

test('the notice goes when it is dismissed, and does not come back', async () => {
	test.setTimeout(180_000);
	await visitPages(anna);
	await offline(anna);
	await report(anna, OFFLINE, 12);
	await report(anna, OPEN, 9);
	await remove(OFFLINE);
	await remove(OPEN);
	await online(anna);
	await expect(notice(anna)).toContainText(`Patrull ${OPEN} och ${OFFLINE} är borttagna ur tävlingen. Dina rapporter är sparade.`, { timeout: 30_000 });
	await notice(anna).getByRole('button', { name: 'OK' }).click();
	await expect(notice(anna)).toBeEmpty();
	await expect(notice(anna)).toBeFocused();
	await anna.reload();
	await expect(anna.getByTestId('sync-pill')).toContainText('Synkad');
	await expect(notice(anna)).toBeEmpty();
	await restore(OFFLINE);
	await restore(OPEN);
	await expect.poll(() => inList(anna, OPEN), { timeout: 40_000 }).toBe(true);
	await anna.goto(`/f/${SLUG}`);
});

test('removed while the score is being entered: what is entered stays and can be saved; a page with nothing entered says it', async ({ browser }) => {
	test.setTimeout(240_000);
	await clearScores([OPEN], STATION);
	const erik = await phone(browser, 'Erik Tittar');
	await openScore(anna, OPEN);
	await openScore(erik, OPEN);
	await anna.getByRole('button', { name: '17', exact: true }).click();
	const pad = anna.getByRole('button', { name: '17', exact: true });
	const before = await pad.boundingBox();
	await remove(OPEN);
	await expect(erik.getByRole('heading', { name: `Patrull ${OPEN} är borttagen` })).toBeVisible({ timeout: 30_000 });
	await shot(erik, 'missing');
	await erik.context().close();

	await expect(anna.getByTestId('patrol-removed')).toContainText('Borttagen. Du kan ändå spara.', { timeout: 30_000 });
	expect(await pad.boundingBox()).toEqual(before);
	await expect(pad).toHaveAttribute('aria-pressed', 'true');
	// All of it can be read, also on a narrow phone.
	const told = await anna.getByTestId('patrol-removed').evaluate((e) => {
		const text = document.createRange();
		text.selectNodeContents(e);
		return { right: text.getBoundingClientRect().right, cut: e.scrollWidth > e.clientWidth && getComputedStyle(e).display !== 'inline' };
	});
	expect(told.cut).toBe(false);
	expect(told.right).toBeLessThanOrEqual(390);
	await shot(anna, 'while-entering');
	await anna.getByRole('button', { name: 'Stil 2' }).click();
	await anna.getByRole('button', { name: 'Spara 17 + 2 = 19 p' }).click();
	await expect(anna.getByText('Sparat!')).toBeVisible();
	await expect.poll(() => active(OPEN), { timeout: 30_000 }).toEqual([17]);
	await expect(anna.getByText('Sparat!')).toBeVisible(); // not taken away by the sync
	await leaveSaved(anna);
	await expect(notice(anna)).toContainText(`Patrull ${OPEN} är borttagen`, { timeout: 30_000 });
	await restore(OPEN);
	await expect(notice(anna)).toBeEmpty({ timeout: 30_000 });
});

test('a conflict about it leaves the volunteers, the lead and HQ, and is back and still open after the restore', async ({ browser }) => {
	test.setTimeout(240_000);
	const [erik, lea] = [await phone(browser, 'Erik Sedan'), await phone(browser, 'Lea Ansvarig', true)];
	await report(anna, CONFLICT, 12);
	await expect.poll(() => active(CONFLICT), { timeout: 30_000 }).toEqual([12]);
	await report(erik, CONFLICT, 7);
	for (const p of [anna, erik, lea]) await expect(banner(p)).toContainText(`Konflikt om ${CONFLICT} `, { timeout: 30_000 });
	const conflicts = await hq.context().newPage();
	await conflicts.goto(`/admin/${SLUG}/conflicts`);
	const card = conflicts.getByTestId('conflict').filter({ hasText: String(CONFLICT) });
	await expect(card).toBeVisible();
	// The lead has the page for correcting the score open.
	await log(lea);
	await (await row(lea, CONFLICT)).locator('.row').click();
	await lea.getByRole('button', { name: 'Rätta poängen' }).click();
	await expect(lea.getByRole('heading', { name: /^Rätta poängen/ })).toBeVisible();

	await remove(CONFLICT);
	await expect(card).toHaveCount(0, { timeout: 30_000 });
	await expect(lea.getByRole('heading', { name: `Patrull ${CONFLICT} är borttagen` })).toBeVisible({ timeout: 30_000 });
	await lea.getByRole('link', { name: 'Tillbaka' }).click();
	for (const p of [anna, erik, lea]) await expect(banner(p)).toBeEmpty({ timeout: 30_000 });

	await restore(CONFLICT);
	for (const p of [anna, erik, lea]) await expect(banner(p)).toContainText(`Konflikt om ${CONFLICT} `, { timeout: 30_000 });
	await expect(card).toBeVisible({ timeout: 30_000 });
	for (const p of [erik, lea, conflicts]) await (p === conflicts ? p.close() : p.context().close());
});

test('a report that waits for review is still in the log, without the patrol’s name', async () => {
	test.setTimeout(180_000);
	await visitPages(anna);
	await offline(anna);
	await report(anna, LATE, 5);
	await remove(LATE);
	await sql`update competition set status = 'closed' where slug = ${SLUG}`;
	await online(anna);
	await expect(anna.getByTestId('sync-pill')).not.toContainText('väntar', { timeout: 30_000 });
	await log(anna);
	const gone = anna.getByTestId('gone-reports');
	await expect(gone).toContainText(`Patrull ${LATE}`, { timeout: 30_000 });
	await expect(gone).toContainText('5 + 2');
	await expect(gone).toContainText('granskar den om patrullen återställs');
	const [{ name }] = await sql`select name from patrol where id = ${await patrolId(LATE)}`;
	await expect(anna.locator('main')).not.toContainText(name as string);
	await noSideways(anna);
	await shot(anna, 'log');
	await sql`update competition set status = 'live' where slug = ${SLUG}`;
	await restore(LATE);
	await expect(gone).toHaveCount(0, { timeout: 40_000 });
	await expect(await row(anna, LATE)).toContainText('Väntar på granskning');
});

test('the start & finish desk: the status is kept, and the card says why the patrol is gone', async ({ browser }) => {
	test.setTimeout(180_000);
	const desk = await (await browser.newContext({ viewport: { width: 1280, height: 800 } })).newPage();
	await join(desk, await createInvite(null), 'Dag Skrivbord');
	await expect(desk.getByTestId(`row-${DESK}`)).toBeVisible();
	await desk.waitForTimeout(1000);
	await offline(desk);
	const before = await statusOf(DESK);
	await desk.getByLabel('Patrullnummer').fill(String(DESK));
	await desk.getByRole('button', { name: 'Registrera' }).click();
	await expect(desk.getByTestId('last-scan')).toBeVisible();
	await remove(DESK);
	await online(desk);
	await expect(notice(desk)).toContainText(`Patrull ${DESK} är borttagen ur tävlingen. Ändringen är sparad.`, { timeout: 30_000 });
	await expect(desk.getByTestId(`row-${DESK}`)).toHaveCount(0);
	await expect(desk.getByTestId('last-gone')).toBeVisible();
	await shot(desk, 'desk');
	expect(await statusOf(DESK)).not.toBe(before);
	await restore(DESK);
	await expect(notice(desk)).toBeEmpty({ timeout: 30_000 });
	await expect(desk.getByTestId('last-scan')).toBeVisible();
	await desk.context().close();
});
