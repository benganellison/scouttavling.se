/**
 * Station leads (kontrollansvariga) on their phones: deciding conflicts between other volunteers,
 * correcting scores, getting and losing the role, and no connection. HQ watches.
 * Run: (in apps/web) PORT=5203 scripts/dev-server.sh start && npx playwright test -c e2e/lead.config.ts
 */
import { test, expect, type Browser, type Page } from '@playwright/test';
import QRCode from 'qrcode';
import { SLUG, clearScores, compId, createInvite, patrolId, scoresFor, sql } from './field-db.ts';
import { join, packOf, pickByNumber, scoreK6 } from './field-phone.ts';
import { login } from './support.ts';

test.describe.configure({ mode: 'serial' });

const STATION = 'Första hjälpen';
const PATROLS = [119, 128, 133, 136, 141];

let lea: Page;
let anna: Page;
let erik: Page;
let cia: Page;
let hq: Page;
let live: Page;
let invites: Page;

const shot = (p: Page, name: string, fullPage = false) => p.screenshot({ path: `e2e/screenshots/lead-${name}.png`, fullPage });
const newPhone = async (browser: Browser) => (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
const phone = async (browser: Browser, name: string, station = STATION, lead = false) => {
	const p = await newPhone(browser);
	await join(p, await createInvite(station, lead), name);
	await expect(p.getByTestId('sync-pill')).toContainText('Synkad');
	return p;
};
const banner = (p: Page) => p.getByTestId('conflict-banner');
const mark = (p: Page) => p.getByTestId('lead-mark');
const card = (p: Page, nr: number) => p.getByTestId('lead-conflict').filter({ hasText: String(nr) });
const choice = (p: Page, nr: number, name: string) => card(p, nr).getByRole('radio', { name: new RegExp(`^${name}`) });
const hqCard = (nr: number) => hq.getByTestId('conflict').filter({ hasText: String(nr) });
const home = (p: Page) => p.getByRole('link', { name: 'Kontroll', exact: true }).click();
const done = async (p: Page) => {
	await p.getByRole('link', { name: 'Skanna nästa patrull' }).click();
	await p.getByRole('link', { name: 'Stäng' }).click();
};
const report = async (p: Page, nr: number, points: number, style = 2) => {
	await scoreK6(p, nr, points, style);
	await done(p);
};
/** Before going offline: the dev server serves route chunks lazily (a build precaches them). */
const visitScore = async (p: Page) => {
	await pickByNumber(p, 128);
	await p.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }).click();
	await p.getByRole('link', { name: 'Tillbaka' }).click();
	await p.getByRole('link', { name: 'Stäng' }).click();
};
const offline = (p: Page) => p.context().setOffline(true);
const online = async (p: Page) => {
	await p.context().setOffline(false);
	await p.evaluate(() => dispatchEvent(new Event('online')));
};
const points = async (nr: number, station = STATION) => (await scoresFor(nr, station)).filter((s) => s.state === 'active').map((s) => s.points);
const decidedBy = async (nr: number) =>
	(await sql`select decided_by from score where patrol_id = ${await patrolId(nr)} and decision is not null`).map((r) => r.decided_by);
const openConflicts = async (nr: number) => (await sql`select id from conflict where patrol_id = ${await patrolId(nr)} and status = 'open'`).length;
const outbox = (p: Page) =>
	p.evaluate(
		() =>
			new Promise<{ type: string; state: string }[]>((resolve) => {
				const req = indexedDB.open('st-field');
				req.onsuccess = () => {
					const get = req.result.transaction('outbox').objectStore('outbox').getAll();
					get.onsuccess = () => resolve(get.result.map((r: { type: string; state: string }) => ({ type: r.type, state: r.state })));
				};
			})
	);
const noSideways = async (p: Page) => expect(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
/** Two reports that differ, both with the server. */
const conflictOn = async (nr: number, a = 12, b = 7) => {
	await report(anna, nr, a);
	await expect.poll(() => points(nr), { timeout: 20_000 }).toEqual([a]);
	await report(erik, nr, b);
	await expect.poll(() => openConflicts(nr), { timeout: 20_000 }).toBe(1);
};
/** Lea's conflict page, with this conflict on it. */
const openPage = async (nr: number, p = lea) => {
	await expect(banner(p).getByRole('link')).toBeVisible({ timeout: 30_000 });
	await banner(p).getByRole('link').click();
	await expect(card(p, nr)).toBeVisible({ timeout: 30_000 });
};
const correctPage = async (p: Page, nr: number) => {
	await p.getByRole('link', { name: 'Logg' }).click();
	await p.locator(`[data-patrol="${await patrolId(nr)}"] .row`).click();
	await p.getByRole('button', { name: 'Rätta poängen' }).click();
	await expect(p.getByRole('heading', { name: /^Rätta poängen/ })).toBeVisible();
};
const roleButton = (name: string, give: boolean) =>
	invites.getByRole('button', { name: give ? `Gör till kontrollansvarig: ${name}` : `Ta bort rollen kontrollansvarig från ${name}` });

test.beforeAll(async ({ browser }) => {
	test.setTimeout(180_000);
	await clearScores(PATROLS, STATION);
	await clearScores([137], 'Mål');
	await sql`delete from conflict where competition_id = ${await compId()}`;
	[anna, erik, cia] = [await phone(browser, 'Anna Först'), await phone(browser, 'Erik Sedan'), await phone(browser, 'Cia Utanför')];
	hq = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
	await login(hq);
	live = await hq.context().newPage();
	invites = await hq.context().newPage();
	await live.goto(`/admin/${SLUG}/live`);
	await hq.goto(`/admin/${SLUG}/conflicts`);
	const [st] = await sql`select id from station where competition_id = ${await compId()} and name = ${STATION}`;
	await invites.goto(`/admin/${SLUG}/invites?s=${st.id}`);
});
test.afterAll(async () => {
	for (const p of [lea, anna, erik, cia, hq]) await p?.context().close();
	await sql.end();
});

test('joins with the lead’s code, sees a conflict between two others and decides it with the keyboard; HQ watches without an alarm', async ({ browser }) => {
	test.setTimeout(180_000);
	lea = await newPhone(browser);
	await lea.goto(`/j/${await createInvite(STATION, true)}`);
	await expect(lea.getByText('Du går med som kontrollansvarig.')).toBeVisible();
	await lea.getByLabel('Vad heter du?').fill('Lea Ansvarig');
	await lea.getByRole('button', { name: 'Öppna min kontroll' }).click();
	await expect(mark(lea)).toContainText('Kontrollansvarig');
	await expect(mark(anna)).toBeEmpty();
	await expect(banner(lea)).toBeEmpty();
	await shot(lea, 'home');

	// Erik writes a note with his report: only the lead and HQ may see it.
	await report(anna, 136, 12);
	await expect.poll(() => points(136), { timeout: 20_000 }).toEqual([12]);
	await pickByNumber(erik, 136);
	await expect(erik.getByRole('dialog')).toContainText('kontrollansvarig eller ledningen avgör vilken rapport som gäller', { timeout: 20_000 });
	await erik.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }).click();
	await erik.getByRole('button', { name: '7', exact: true }).click();
	await erik.getByRole('button', { name: 'Stil 2' }).click();
	await erik.getByRole('button', { name: '+ Anteckning (valfritt)' }).click();
	await expect(erik.getByLabel('Anteckning')).toHaveAccessibleDescription(/Kontrollansvarig och ledningen kan läsa den/);
	await shot(erik, 'volunteer-note');
	await erik.getByLabel('Anteckning').fill('Såg numret på västen');
	await erik.locator('button.save').click();
	await done(erik);

	await expect(banner(lea)).toContainText(/Konflikt om 136 .*\. Avgör vilken rapport som gäller\./, { timeout: 30_000 });
	await expect(banner(lea).getByRole('link')).toHaveCount(1);
	await noSideways(lea);
	await shot(lea, 'banner');
	await pickByNumber(lea, 141);
	await lea.getByRole('button', { name: 'Ja, sätt poäng' }).click();
	await expect(banner(lea)).toContainText('Konflikt om 136 ');
	await expect(lea.locator('button.save')).toBeInViewport({ ratio: 1 });
	await shot(lea, 'banner-score');
	await lea.getByRole('link', { name: 'Tillbaka' }).click();
	await lea.getByRole('link', { name: 'Stäng' }).click();

	// HQ sees it, and is not alarmed. An ordinary volunteer gets nothing of it.
	await expect(hqCard(136)).toContainText('Väntar på kontrollansvarig', { timeout: 20_000 });
	await expect(live.locator('.alarm.conflict')).toHaveCount(0);
	await expect.poll(() => packOf(cia).then((x) => x.scores.some((s) => s.by === 'Anna Först')), { timeout: 30_000 }).toBe(true);
	expect(await packOf(cia)).not.toHaveProperty('lead');
	expect(JSON.stringify(await packOf(cia))).not.toContain('Såg numret');
	for (const p of [anna, erik]) await expect(banner(p)).toContainText('Konflikt om 136 ', { timeout: 30_000 });
	expect(JSON.stringify(await packOf(anna))).not.toContain('Såg numret');
	await banner(anna).getByRole('link').click();
	const panel = anna.getByRole('region', { name: /^Konflikt om 136 / });
	await expect(panel).toContainText('Annars avgör kontrollansvarig eller ledningen vilken som gäller');
	await panel.getByRole('button', { name: 'Skriv en kommentar till kontrollansvarig eller ledningen' }).click();
	await expect(panel.getByLabel('Kommentar till kontrollansvarig eller ledningen')).toHaveAccessibleDescription(
		/Bara kontrollansvarig och ledningen kan läsa den/
	);
	await shot(anna, 'volunteer-panel');
	await panel.getByRole('button', { name: 'Avbryt' }).click();

	// The whole decision with the keyboard.
	await banner(lea).getByRole('link').focus();
	await lea.keyboard.press('Enter');
	await expect(lea.locator(`#konflikt-${await patrolId(136)}`)).toBeFocused();
	await expect(banner(lea)).toBeEmpty(); // the page says it itself
	await expect(lea.getByTestId('lead-result')).toContainText('1 öppen konflikt');
	await expect(card(lea, 136).getByTestId('lead-report')).toHaveCount(2);
	await expect(card(lea, 136).getByTestId('lead-report').filter({ hasText: 'Anna Först' })).toContainText(
		/Gäller nu[\s\S]*Rapporterade \d\d:\d\d[\s\S]*12 \+ 2/
	);
	await expect(card(lea, 136).getByTestId('lead-report').filter({ hasText: 'Erik Sedan' })).toContainText('Kommentar: Såg numret på västen');
	await expect(choice(lea, 136, 'Anna Först')).toHaveAccessibleDescription(/^Gäller nu Rapporterade \d\d:\d\d.* 12 \+ 2/);
	await expect(choice(lea, 136, 'Erik Sedan')).toHaveAccessibleDescription(/^Rapporterade/);
	await expect(card(lea, 136).locator('label :is(div, dl, p, ul, h3)')).toHaveCount(0);
	const use = lea.getByRole('button', { name: 'Använd den här rapporten' });
	await expect(use).toBeDisabled();
	await noSideways(lea);
	await shot(lea, 'conflict');
	await lea.keyboard.press('Tab');
	await expect(choice(lea, 136, 'Anna Först')).toBeFocused();
	await lea.keyboard.press('ArrowDown');
	await expect(choice(lea, 136, 'Erik Sedan')).toBeChecked();
	await shot(lea, 'conflict-chosen');
	await lea.keyboard.press('Tab');
	await expect(use).toBeFocused();
	await lea.keyboard.press('Enter');
	await expect(lea.getByTestId('lead-result')).toContainText('Rapporten används.');
	await expect(lea.getByRole('heading', { name: 'Konflikter' })).toBeFocused();
	await expect(lea.getByTestId('lead-result')).toContainText('Inga öppna konflikter.');
	await shot(lea, 'decided');
	expect(await points(136)).toEqual([7]);
	expect(await decidedBy(136)).toEqual(['lead']);
	await expect(hqCard(136)).toHaveCount(0, { timeout: 20_000 });
	await expect(live.locator('.alarm.conflict')).toHaveCount(0);
	for (const p of [anna, erik]) await expect(banner(p)).toBeEmpty({ timeout: 30_000 });
	expect(await outbox(lea)).toEqual([]);
	for (const p of [lea, anna]) await home(p);
});

test('without a connection: said, the choice stays, and nothing is decided or queued; a lost answer is not carried out twice', async () => {
	test.setTimeout(180_000);
	await conflictOn(141);
	await openPage(141);
	await offline(lea);
	await choice(lea, 141, 'Erik Sedan').check();
	const use = lea.getByRole('button', { name: 'Använd den här rapporten' });
	await use.click();
	await expect(lea.getByTestId('lead-problem')).toContainText('Ingen kontakt med servern. Inget har ändrats');
	await expect(choice(lea, 141, 'Erik Sedan')).toBeChecked();
	await expect(use).toBeEnabled();
	await shot(lea, 'offline');
	expect(await outbox(lea)).toEqual([]);

	// Back again: nothing goes by itself, also after a sync.
	const synced = lea.waitForResponse((r) => r.url().includes('/snapshot'), { timeout: 30_000 });
	await online(lea);
	await synced;
	await lea.waitForTimeout(1000);
	expect(await openConflicts(141)).toBe(1);
	expect(await points(141)).toEqual([12]);

	// The server gets it, but the answer is lost.
	const sent: string[] = [];
	await lea.route('**/snapshot*', (r) => r.abort());
	await lea.route('**/lead', async (r) => {
		sent.push(r.request().postData()!);
		await r.fetch();
		await r.abort();
	});
	await use.click();
	await expect(lea.getByTestId('lead-problem')).toContainText('osäkert om beslutet kom fram');
	expect(await openConflicts(141)).toBe(0);
	await shot(lea, 'no-answer');
	await lea.unroute('**/lead');
	await lea.unroute('**/snapshot*');
	const again = lea.waitForRequest('**/lead');
	await use.click();
	expect((await again).postData()).toBe(sent[0]);
	await expect(lea.getByTestId('lead-result')).toContainText('Rapporten används.');
	expect(await points(141)).toEqual([7]);
	for (const p of [anna, erik]) await expect(banner(p)).toBeEmpty({ timeout: 30_000 });
	await home(lea);
});

test('somebody else decides, or a report changes, while the lead is choosing: refused, with the current reports', async () => {
	test.setTimeout(180_000);
	await conflictOn(133, 9, 4);
	await openPage(133);
	await lea.route('**/snapshot*', (r) => r.abort());
	await choice(lea, 133, 'Erik Sedan').check();
	await report(erik, 133, 6);
	await expect
		.poll(async () => (await sql`select points from report where patrol_id = ${await patrolId(133)} order by points`).map((r) => r.points), { timeout: 20_000 })
		.toEqual([6, 9]);
	await lea.unroute('**/snapshot*');
	await lea.getByRole('button', { name: 'Använd den här rapporten' }).click();
	await expect(lea.getByTestId('lead-problem')).toContainText('Konflikten har ändrats.');
	await expect(card(lea, 133).getByTestId('lead-report').filter({ hasText: 'Erik Sedan' })).toContainText('6 + 2');
	await expect(choice(lea, 133, 'Erik Sedan')).not.toBeChecked();
	await shot(lea, 'refused');

	// It changes again, and this time the phone knows before she decides: it stays put until she asks. The
	// whole card can be pressed, also its text.
	await card(lea, 133).getByText('9 + 2').click({ force: true }); // the label lies over it
	await expect(choice(lea, 133, 'Anna Först')).toBeChecked();
	const places = async () =>
		Promise.all([choice(lea, 133, 'Anna Först'), choice(lea, 133, 'Erik Sedan'), lea.getByRole('button', { name: 'Använd den' })].map((x) => x.boundingBox()));
	const before = await places();
	await report(erik, 133, 5);
	await expect(card(lea, 133).getByRole('button', { name: 'Visa hur det är nu' })).toBeVisible({ timeout: 30_000 });
	await expect(card(lea, 133).getByRole('status')).toContainText('Något har ändrats sedan du började välja.');
	expect(await places()).toEqual(before);
	await expect(card(lea, 133).getByTestId('lead-report').filter({ hasText: 'Erik Sedan' })).toContainText('6 + 2');
	await shot(lea, 'changed');
	await card(lea, 133).getByRole('button', { name: 'Visa hur det är nu' }).click();
	await expect(card(lea, 133).getByTestId('lead-report').filter({ hasText: 'Erik Sedan' })).toContainText('5 + 2');

	// HQ decides while Lea is choosing.
	await choice(lea, 133, 'Erik Sedan').check();
	await hqCard(133).getByTestId('report').filter({ hasText: 'Anna Först' }).getByRole('button', { name: 'Använd den här rapporten' }).click();
	await expect(hq.getByText('Rapporten används.')).toBeVisible();
	await expect(card(lea, 133)).toHaveCount(0, { timeout: 30_000 });
	await expect(lea.getByTestId('lead-result')).toContainText('är över');
	expect(await points(133)).toEqual([9]);
	await home(lea);
});

test('what HQ has decided stays HQ’s: the lead sees the conflict, without choices, and can’t correct the score', async () => {
	test.setTimeout(180_000);
	// 133 is HQ's since the last test.
	await report(erik, 133, 3);
	await expect(banner(lea)).toContainText(/Konflikt om 133 .*\. Ledningen avgör den\./, { timeout: 40_000 });
	await banner(lea).getByRole('link').click();
	await expect(card(lea, 133).getByTestId('hq-only')).toContainText('Ledningen avgör den här konflikten.');
	await expect(card(lea, 133).getByTestId('lead-report')).toHaveCount(2);
	await expect(card(lea, 133).getByRole('radio')).toHaveCount(0);
	await shot(lea, 'hq-only');
	await expect(live.locator('.alarm.conflict')).toHaveCount(1, { timeout: 20_000 });
	await lea.goto(`/f/${SLUG}/correct/133`);
	await expect(lea.getByTestId('hq-only')).toContainText('Ledningen har bestämt poängen');
	await expect(lea.getByRole('button', { name: /Skriv ny|Ta bort/ })).toHaveCount(0);
	// The volunteer is told the same.
	await expect(banner(erik)).toContainText('Konflikt om 133 ', { timeout: 30_000 });
	await banner(erik).getByRole('link').click();
	const panel = erik.getByRole('region', { name: /^Konflikt om 133 / });
	await expect(panel).toContainText('Annars avgör ledningen vilken som gäller');
	await shot(erik, 'volunteer-panel-hq');
	await panel.getByRole('button', { name: 'Ta tillbaka min rapport' }).click();
	await panel.getByRole('button', { name: 'Ja, ta tillbaka' }).click();
	await expect.poll(() => openConflicts(133), { timeout: 20_000 }).toBe(0);
	await home(erik);
	await lea.getByRole('link', { name: 'Tillbaka till loggen' }).click();
	await home(lea);
});

test('corrects a score, removes it and puts it back; the ordinary score page is as before, also without coverage', async () => {
	test.setTimeout(180_000);
	await report(anna, 119, 10);
	await expect.poll(() => points(119), { timeout: 20_000 }).toEqual([10]);
	await expect.poll(() => packOf(lea).then((x) => JSON.stringify(x.scores).includes('"points":10,"stylePoints":2')), { timeout: 30_000 }).toBe(true);
	await correctPage(lea, 119);
	await expect(lea.getByTestId('score-now')).toHaveText('10 + 2');
	await lea.getByRole('button', { name: 'Skriv ny poäng' }).click();
	await expect(lea.getByRole('heading', { name: 'Vilken poäng ska gälla?' })).toBeFocused();
	await lea.getByRole('button', { name: '15', exact: true }).click();
	await lea.getByRole('button', { name: 'Stil 3' }).click();
	await noSideways(lea);
	await shot(lea, 'correct');
	await offline(lea);
	await lea.getByRole('button', { name: 'Spara rättningen' }).click();
	await expect(lea.getByTestId('lead-problem')).toContainText('Ingen kontakt med servern.');
	await expect(lea.getByRole('button', { name: '15', exact: true })).toHaveAttribute('aria-pressed', 'true');
	await shot(lea, 'correct-offline');
	await online(lea);
	await lea.getByRole('button', { name: 'Spara rättningen' }).click();
	await expect(lea.getByTestId('lead-result')).toContainText('Poängen är rättad.');
	await expect(lea.getByTestId('score-now')).toHaveText('15 + 3');
	await expect(lea.getByRole('heading', { name: /^Rätta poängen/ })).toBeFocused();
	expect(await points(119)).toEqual([15]);
	expect(await decidedBy(119)).toEqual(['lead']);

	await lea.getByRole('button', { name: 'Ta bort…' }).click();
	await expect(lea.getByRole('heading', { name: /^Ta bort poängen för 119 / })).toBeFocused();
	await shot(lea, 'remove');
	await lea.getByRole('button', { name: 'Avbryt' }).click();
	await expect(lea.getByRole('button', { name: 'Skriv ny poäng' })).toBeFocused();
	await lea.getByRole('button', { name: 'Ta bort…' }).click();
	await lea.getByRole('button', { name: 'Ja, ta bort' }).click();
	await expect(lea.getByTestId('lead-result')).toContainText('Poängen är borttagen.');
	await expect(lea.getByTestId('score-now')).toHaveText('Ingen poäng');
	expect(await points(119)).toEqual([]);
	await shot(lea, 'removed');

	// Removed by mistake: it is still in the lead's log.
	await lea.getByRole('link', { name: 'Tillbaka till loggen' }).click();
	const row = lea.locator(`[data-patrol="${await patrolId(119)}"]`);
	await expect(row).toContainText('borttagen');
	await row.locator('.row').click();
	await shot(lea, 'log');
	await row.getByRole('button', { name: 'Rätta poängen' }).click();
	await lea.getByRole('button', { name: 'Skriv ny poäng' }).click();
	await lea.getByRole('button', { name: '10', exact: true }).click();
	await lea.getByRole('button', { name: 'Stil 2' }).click();
	await lea.getByRole('button', { name: 'Spara rättningen' }).click();
	await expect(lea.getByTestId('lead-result')).toContainText('Poängen är rättad.');
	expect(await points(119)).toEqual([10]);
	await lea.getByRole('link', { name: 'Tillbaka till loggen' }).click();
	await home(lea);

	// Her own report, without coverage, is queued like anybody's, and changing it is no correction.
	await visitScore(lea);
	await offline(lea);
	await report(lea, 128, 11);
	expect(await outbox(lea)).toEqual([{ type: 'SetScore', state: 'pending' }]);
	await online(lea);
	await expect.poll(() => points(128), { timeout: 20_000 }).toEqual([11]);
	await pickByNumber(lea, 128);
	await expect(lea.getByRole('dialog').getByRole('button', { name: /Rätta poängen/ })).toHaveCount(0);
	await lea.getByRole('button', { name: 'Ändra poäng' }).click();
	await lea.getByRole('button', { name: '13', exact: true }).click();
	await lea.locator('button.save').click();
	await done(lea);
	await expect.poll(() => points(128), { timeout: 20_000 }).toEqual([13]);
	expect(await decidedBy(128)).toEqual([]);
});

test('a report comes while the lead is entering a correction: nothing moves, and it is refused until she has seen it', async () => {
	test.setTimeout(180_000);
	await correctPage(lea, 119);
	await lea.getByRole('button', { name: 'Skriv ny poäng' }).click();
	const pad = lea.getByRole('button', { name: '15', exact: true });
	await pad.click();
	await lea.getByRole('button', { name: 'Stil 3' }).click();
	const before = await pad.boundingBox();
	await report(erik, 119, 7);
	await expect.poll(() => packOf(lea).then((x) => x.lead!.conflicts.length), { timeout: 30_000 }).toBe(1);
	await lea.waitForTimeout(500);
	expect(await pad.boundingBox()).toEqual(before);
	await expect(lea.getByRole('link', { name: /konflikt/i })).toHaveCount(0);

	await lea.getByRole('button', { name: 'Spara rättningen' }).click();
	await expect(lea.getByTestId('lead-problem')).toContainText('Titta på konflikten innan du rättar.');
	await expect(lea.getByTestId('arrived')).toContainText('Erik Sedan 7 + 2');
	await expect(lea.getByTestId('arrived')).toHaveAttribute('href', new RegExp(`/conflicts\\?konflikt=${await patrolId(119)}`));
	for (const name of ['15', 'Stil 3']) await expect(lea.getByRole('button', { name, exact: true })).toHaveAttribute('aria-pressed', 'true');
	await noSideways(lea);
	await shot(lea, 'correct-arrived');
	expect([await points(119), await openConflicts(119)]).toEqual([[10], 1]);

	// Now she has seen it, and decides all the same.
	await lea.getByRole('button', { name: 'Spara rättningen' }).click();
	await expect(lea.getByTestId('lead-result')).toContainText('Poängen är rättad.');
	expect([await points(119), await openConflicts(119)]).toEqual([[15], 0]);
	await lea.getByRole('link', { name: 'Tillbaka till loggen' }).click();
	await home(lea);
});

test('HQ gives the role to a phone with an unsent report, and takes it back while its page is open', async () => {
	test.setTimeout(240_000);
	await visitScore(cia);
	await offline(cia);
	await report(cia, 128, 5);
	await roleButton('Cia Utanför', true).click();
	await expect(roleButton('Cia Utanför', false)).toBeVisible();
	await expect(mark(cia)).toBeEmpty();
	await online(cia);
	// The report arrives, and makes a conflict she can decide. She has not joined again.
	await expect(mark(cia)).toContainText('Kontrollansvarig', { timeout: 30_000 });
	await expect.poll(() => openConflicts(128), { timeout: 20_000 }).toBe(1);
	for (const p of [cia, lea]) await expect(banner(p)).toContainText('Konflikt om 128 ', { timeout: 30_000 });
	await expect(banner(cia).getByRole('link')).toHaveCount(1); // hers and the station's is one
	await openPage(128, cia);
	await expect(card(cia, 128).getByTestId('lead-report').filter({ hasText: 'Cia Utanför' })).toContainText('Din rapport');

	// The phone has not heard when the role goes: the server refuses, and everything is gone at once.
	await cia.route('**/snapshot*', (r) => r.abort());
	await choice(cia, 128, 'Cia Utanför').check();
	await roleButton('Cia Utanför', false).click();
	await expect(roleButton('Cia Utanför', true)).toBeVisible();
	await cia.getByRole('button', { name: 'Använd den här rapporten' }).click();
	await expect(cia.getByTestId('lead-problem')).toContainText('Du är inte kontrollansvarig.');
	await expect(cia.getByTestId('lead-conflict')).toHaveCount(0);
	expect(await packOf(cia)).not.toHaveProperty('lead');
	await shot(cia, 'role-gone');
	expect(await openConflicts(128)).toBe(1);
	expect(await points(128)).toEqual([13]);
	await cia.unroute('**/snapshot*');
	await home(cia);
	await expect(mark(cia)).toBeEmpty();
	await expect(banner(cia)).toContainText('Konflikt om 128 ', { timeout: 30_000 }); // she is still part of it

	// Lea loses it at the next sync, while entering a score: nothing moves, but the conflict is not named.
	await pickByNumber(lea, 141);
	await lea.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }).click();
	await lea.getByRole('button', { name: '17', exact: true }).click();
	const pad = lea.getByRole('button', { name: '17', exact: true });
	const before = await pad.boundingBox();
	await roleButton('Lea Ansvarig', false).click();
	await expect(banner(lea)).toHaveText('Du är inte längre kontrollansvarig.', { timeout: 30_000 });
	expect(await pad.boundingBox()).toEqual(before);
	await expect(pad).toHaveAttribute('aria-pressed', 'true');
	await shot(lea, 'role-gone-score');
	expect(await packOf(lea)).not.toHaveProperty('lead');
	await lea.getByRole('link', { name: 'Tillbaka' }).click();
	await lea.getByRole('link', { name: 'Stäng' }).click();
	await expect(mark(lea)).toBeEmpty();
	await expect(live.locator('.alarm.conflict')).toHaveCount(1, { timeout: 20_000 });
});

test('a report that lacks a score item: the lead says what happens to the others’', async ({ browser }) => {
	test.setTimeout(180_000);
	const [mia, tor] = [await phone(browser, 'Mia Mål', 'Mål'), await phone(browser, 'Tor Mål', 'Mål')];
	const goal = async (p: Page, skill: number, found: number) => {
		await pickByNumber(p, 137);
		await p.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }).click();
		await p.getByRole('button', { name: 'Oöppnat · 20 p' }).click();
		await p.getByRole('button', { name: String(skill), exact: true }).click();
		for (let i = 0; i < found; i++) await p.getByRole('button', { name: 'Öka Orientering' }).click();
		await p.locator('button.save').click();
		await done(p);
	};
	await goal(mia, 15, 8);
	await expect.poll(async () => (await scoresFor(137, 'Mål')).length, { timeout: 20_000 }).toBe(4);
	await goal(tor, 3, 8);
	await expect.poll(() => openConflicts(137), { timeout: 20_000 }).toBe(1);
	// The app always reports every item; reports with fewer come from a station that has got more since.
	await sql`delete from report r using device d, score_item i
		where d.id = r.device_id and i.id = r.item_id and d.display_name = 'Tor Mål' and i.name = 'Orientering'`;
	const lead = await phone(browser, 'Mio Ansvarig', 'Mål', true);
	await openPage(137, lead);
	await choice(lead, 137, 'Tor Mål').check();
	const use = lead.getByRole('button', { name: 'Använd den här rapporten' });
	await expect(use).toBeDisabled();
	const rest = lead.getByRole('group', { name: 'Tor Mål rapporterade inte Orientering. Behåll poängen där?' });
	await rest.getByRole('radio', { name: 'Ja, behåll' }).check();
	await noSideways(lead);
	await use.scrollIntoViewIfNeeded();
	await shot(lead, 'missing');
	await use.click();
	await expect(lead.getByTestId('lead-result')).toContainText('Rapporten används.');
	const by = new Map(
		(await sql`select i.name, s.points, s.state from score s join score_item i on i.id = s.item_id where s.patrol_id = ${await patrolId(137)}`).map((r) => [
			r.name,
			r
		])
	);
	expect(by.get('Händighet')).toMatchObject({ points: 3, state: 'active' });
	expect(by.get('Orientering')).toMatchObject({ state: 'active' });
	for (const p of [mia, tor, lead]) await p.context().close();
});

test('the pages with codes say how many are missing, also when it is one', async () => {
	const cid = await compId();
	const [st] = await sql`select id from station where competition_id = ${cid} and name = ${STATION}`;
	const without = async (lead: boolean) =>
		(
			await sql`select id from station s where competition_id = ${cid} and not exists
				(select 1 from invite i where i.station_id = s.id and i.lead = ${lead} and i.revoked_at is null and i.secret_enc is not null)`
		).length;
	const [{ stations }] = await sql`select count(*)::int as stations from station where competition_id = ${cid}`;
	for (const [path, lead, text, sheet] of [
		['leads', true, '1 kontroll har ingen kod', 'lead-sheet'],
		['volunteers', false, '1 kontroll har ingen kod', 'volunteer-sheet']
	] as const) {
		const first = await hq.context().newPage();
		await first.goto(`/admin/${SLUG}/print/${path}`);
		const button = { name: /^Skapa kod/ };
		if (await without(lead)) await first.getByRole('button', button).click();
		await expect(first.getByTestId(sheet)).toHaveCount(stations);
		await expect(first.getByRole('button', button)).toHaveCount(0);
		await expect.poll(() => without(lead)).toBe(0);
		await first.close();
		await sql`update invite set revoked_at = now() where station_id = ${st.id} and lead = ${lead}`;
		const page = await hq.context().newPage();
		await page.goto(`/admin/${SLUG}/print/${path}`);
		await expect(page.getByText(text)).toBeVisible();
		await expect(page.getByRole('button', button)).toHaveText('Skapa kod för 1 kontroll');
		await page.close();
	}
});

test('the signs have no code, and the code sheet’s lets a volunteer join', async ({ browser }) => {
	const cid = await compId();
	const [st] = await sql`select id from station where competition_id = ${cid} and name = ${STATION}`;
	const page = await hq.context().newPage();
	await page.goto(`/admin/${SLUG}/print/volunteers`);
	const create = page.getByRole('button', { name: /^Skapa kod/ });
	if (await create.isVisible()) await create.click();
	await expect(create).toHaveCount(0);

	// The station's own code: what the sheet shows is the link on the invites page.
	await page.goto(`/admin/${SLUG}/invites?s=${st.id}`);
	const link = await page.locator('#invlink').inputValue();
	await page.getByRole('link', { name: 'Skriv ut koden på ett eget papper' }).click();
	const sheet = page.getByTestId('volunteer-sheet');
	await expect(sheet).toHaveCount(1);
	await expect(sheet).toContainText(STATION);
	await expect(sheet).toContainText('Funktionär Sätt inte upp på kontrollen');
	const modules = /stroke="#000000" d="([^"]+)"/.exec(await QRCode.toString(link, { type: 'svg', errorCorrectionLevel: 'M', margin: 0 }))![1];
	await expect(sheet.locator(`.qr path[d="${modules}"]`)).toHaveCount(1);

	// Nothing of any code on the signs' page, nor in the data behind it.
	const codes: string[] = [];
	for (const kind of ['volunteers', 'leads']) {
		await page.goto(`/admin/${SLUG}/print/${kind}`);
		codes.push(...(await page.locator('.sheet .qr path[stroke]').evaluateAll((all) => all.map((p) => p.getAttribute('d')!))));
	}
	expect(codes).toContain(modules);
	await page.goto(`/admin/${SLUG}/print/signs`);
	await expect(page.getByRole('region', { name: new RegExp(`^Skylt K\\d+ ${STATION}$`) })).toContainText(STATION);
	for (const text of [
		await page.content(),
		await (await page.request.get(page.url())).text(),
		await (await page.request.get(`${page.url()}/__data.json`)).text()
	]) {
		expect(text).toContain(STATION);
		expect(text).not.toContain('/j/');
		expect(codes.filter((c) => text.includes(c))).toEqual([]);
	}

	// The number stays on the paper, also a wide one that an organiser has chosen.
	for (const code of ['MM', 'MMM', 'LUNCH', 'WWWWWW']) {
		await sql`update station set custom_code = ${code} where id = ${st.id}`;
		await page.reload();
		const sign = page.getByRole('region', { name: `Skylt ${code} ${STATION}` });
		await expect(sign.locator('.code')).toHaveText(code);
		const [paper, text] = await sign.evaluate((el) => {
			const range = document.createRange();
			range.selectNodeContents(el.querySelector('.code')!);
			return [el.getBoundingClientRect(), range.getBoundingClientRect()].map((r) => ({ left: r.left, right: r.right }));
		});
		expect(text.right - text.left).toBeGreaterThan(200);
		expect(text.right).toBeLessThan(paper.right - 18);
	}
	await sql`update station set custom_code = null where id = ${st.id}`;
	await page.close();

	const volunteer = await newPhone(browser);
	await join(volunteer, new URL(link).pathname.split('/').at(-1)!, 'Siv Skanner');
	await expect(volunteer.getByRole('heading', { name: new RegExp(`· ${STATION}$`) })).toBeVisible();
	await volunteer.context().close();
});
