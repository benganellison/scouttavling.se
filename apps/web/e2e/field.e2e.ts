/**
 * Field e2e: join → score → undo → offline queue → Mål multi-item → desk.
 * Run: (in apps/web) PORT=5203 scripts/dev-server.sh start && npx playwright test -c e2e/field.config.ts
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { SLUG, clearScores, createInvite, patrolId, scoresFor, setStatus, sql, statusOf } from './field-db.ts';
import { login } from './support.ts';

test.describe.configure({ mode: 'serial' });

const shot = (page: Page, name: string) => page.screenshot({ path: `e2e/screenshots/field-${name}.png` });

let ctx: BrowserContext;
let page: Page;
let k6Secret: string;

async function join(p: Page, secret: string, name: string) {
	await p.goto(`/j/${secret}`);
	await p.getByLabel('Vad heter du?').fill(name);
	await p.getByRole('button', { name: 'Öppna min kontroll' }).click();
}

async function pickByNumber(p: Page, nr: number) {
	await p.getByRole('link', { name: /Skanna patrull/ }).click();
	await p.getByRole('tab', { name: 'Nummer' }).click();
	for (const d of String(nr)) await p.getByRole('button', { name: d, exact: true }).click();
	await p.getByRole('button', { name: new RegExp(`^${nr}`) }).click();
}

async function scoreK6(p: Page, nr: number, points: number, style: number) {
	await pickByNumber(p, nr);
	await p.getByRole('button', { name: /Ja, sätt poäng|Ändra poäng|Rapportera ändå/ }).click();
	await p.getByRole('button', { name: String(points), exact: true }).click();
	await p.getByRole('button', { name: `Stil ${style}` }).click();
	await p.getByRole('button', { name: `Spara ${points} + ${style} = ${points + style} p` }).click();
	await expect(p.getByText('Sparat!')).toBeVisible();
}

/** The pack the phone holds: what the server has sent it. */
const packOf = (p: Page) =>
	p.evaluate(
		(slug) =>
			new Promise<{ cursor: number; conflicts?: unknown[]; scores: { by: string }[] }>((resolve) => {
				const req = indexedDB.open('st-field');
				req.onsuccess = () => {
					const get = req.result.transaction('packs').objectStore('packs').get(slug);
					get.onsuccess = () => resolve(get.result.pack);
				};
			}),
		SLUG
	);

test.beforeAll(async ({ browser }: { browser: Browser }) => {
	await clearScores([127, 128, 133], 'Första hjälpen');
	await clearScores([127], 'Mål');
	await setStatus(127, 'active');
	await setStatus(108, 'registered');
	await sql`delete from status_event where patrol_id in (select p.id from patrol p join competition c on c.id = p.competition_id where c.slug = ${SLUG} and p.number in (108, 127))`;
	k6Secret = await createInvite('Första hjälpen');
	ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
	page = await ctx.newPage();
});

test.afterAll(async () => {
	await ctx?.close();
	await sql.end();
});

test('1–2: join a station as Anna', async () => {
	await page.goto(`/j/${k6Secret}`);
	await expect(page.getByText('Bengt i tävlingsledningen bjuder in dig till')).toBeVisible();
	await expect(page.getByRole('heading', { name: 'K6 · Första hjälpen' })).toBeVisible();
	await page.getByLabel('Vad heter du?').fill('Anna Berg');
	await expect(page.getByRole('button', { name: 'Öppna min kontroll' })).toBeEnabled();
	await shot(page, 'join');
	await page.getByRole('button', { name: 'Öppna min kontroll' }).click();
	await expect(page).toHaveURL(new RegExp(`/f/${SLUG}$`));
	await expect(page.getByText('Hej Anna · GökOpen 2027')).toBeVisible();
	await expect(page.getByRole('heading', { name: 'K6 · Första hjälpen' })).toBeVisible();
	await expect(page.getByTestId('sync-pill')).toContainText('Synkad');
	await shot(page, 'home');
});

test('3: number pad → 127 → 17 + 3 → save → undo', async () => {
	await page.getByRole('link', { name: /Skanna patrull/ }).click();
	await page.getByRole('tab', { name: 'Nummer' }).click();
	for (const d of '127') await page.getByRole('button', { name: d, exact: true }).click();
	await expect(page.getByTestId('typed')).toContainText('127');
	await shot(page, 'numpad');
	await page.getByRole('button', { name: /^127/ }).click();
	await expect(page.getByRole('heading', { name: 'Uttrarna' })).toBeVisible();
	await expect(page.getByRole('dialog', { name: 'Uttrarna' }).getByText('Spårare · Ekbackens scoutkår')).toBeVisible();
	await shot(page, 'found');
	await page.getByRole('button', { name: 'Ja, sätt poäng' }).click();

	await expect(page.getByRole('button', { name: 'Välj poäng' })).toBeDisabled();
	await page.getByRole('button', { name: '17', exact: true }).click();
	await page.getByRole('button', { name: 'Stil 3' }).click();
	await shot(page, 'score');
	await page.getByRole('button', { name: 'Spara 17 + 3 = 20 p' }).click();
	await expect(page.getByText('Sparat!')).toBeVisible();
	await expect(page.getByText('Sparad i telefonen · skickas automatiskt')).toBeVisible();
	await shot(page, 'saved');
	await page.getByRole('button', { name: /Ångra \(\d+ s\)/ }).click();
	await expect(page.getByText('Ångrat — inget sparades')).toBeVisible();
	// Undone inside the 3 s flush window: nothing ever reaches the server.
	await page.waitForTimeout(4500);
	expect(await scoresFor(127, 'Första hjälpen')).toHaveLength(0);
});

test('4: score again, two more offline, then sync with versions', async () => {
	await page.getByRole('button', { name: '17', exact: true }).click();
	await page.getByRole('button', { name: 'Stil 3' }).click();
	await page.getByRole('button', { name: 'Spara 17 + 3 = 20 p' }).click();
	await expect(page.getByText('Sparat!')).toBeVisible();
	await page.getByRole('link', { name: 'Skanna nästa patrull' }).click();
	await page.getByRole('link', { name: 'Stäng' }).click();
	await expect.poll(async () => (await scoresFor(127, 'Första hjälpen')).length, { timeout: 15_000 }).toBe(1);

	// Visit the log once while online (the dev server serves route chunks lazily; a build precaches them).
	await page.getByRole('link', { name: 'Logg' }).click();
	await expect(page.getByTestId('sync-127')).toHaveAttribute('data-sync', 'synced');
	await page.getByRole('link', { name: 'Kontroll' }).click();

	await ctx.setOffline(true);
	await scoreK6(page, 128, 12, 4);
	await page.getByRole('link', { name: 'Skanna nästa patrull' }).click();
	await page.getByRole('link', { name: 'Stäng' }).click();
	await scoreK6(page, 133, 9, 2);
	await page.getByRole('link', { name: 'Skanna nästa patrull' }).click();
	await page.getByRole('link', { name: 'Stäng' }).click();
	await page.getByRole('link', { name: 'Logg' }).click();
	await expect(page.getByText('Ingen täckning just nu')).toBeVisible({ timeout: 20_000 });
	await expect(page.getByText('2 rapporter väntar')).toBeVisible();
	await expect(page.getByTestId('sync-pill')).toContainText('2 väntar');
	await expect(page.getByTestId('sync-128')).toHaveAttribute('data-sync', 'pending');
	await shot(page, 'log-offline');
	expect(await scoresFor(128, 'Första hjälpen')).toHaveLength(0);

	await ctx.setOffline(false);
	await page.evaluate(() => dispatchEvent(new Event('online')));
	await expect(page.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 20_000 });
	await expect(page.getByTestId('sync-133')).toHaveAttribute('data-sync', 'synced');
	await shot(page, 'log-synced');

	for (const [nr, p, s] of [
		[127, 17, 3],
		[128, 12, 4],
		[133, 9, 2]
	]) {
		const rows = await scoresFor(nr, 'Första hjälpen');
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ points: p, style_points: s, version: 1, state: 'active', origin: 'device' });
	}

	// Edit through the log: re-opens score entry with current values and baseVersion → version 2.
	await page.getByRole('button', { name: /Uttrarna 127/ }).click();
	await page.getByRole('button', { name: 'Ändra poäng' }).click();
	await expect(page.getByRole('button', { name: 'Spara 17 + 3 = 20 p' })).toBeEnabled();
	await page.getByRole('button', { name: '18', exact: true }).click();
	await page.getByRole('button', { name: 'Spara 18 + 3 = 21 p' }).click();
	await expect(page.getByText('Sparat!')).toBeVisible();
	await expect.poll(async () => (await scoresFor(127, 'Första hjälpen'))[0]?.version, { timeout: 15_000 }).toBe(2);
});

test('5: Mål station with all four items on one screen', async ({ browser }) => {
	const secret = await createInvite('Mål');
	const c = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const p = await c.newPage();
	await join(p, secret, 'Lena');
	await expect(p.getByRole('heading', { name: 'K14 · Mål' })).toBeVisible();
	await pickByNumber(p, 127);
	await p.getByRole('button', { name: 'Ja, sätt poäng' }).click();
	await expect(p.getByText('Målregistrering')).toBeVisible();
	await p.getByRole('button', { name: 'Oöppnat · 20 p' }).click();
	await p.getByRole('button', { name: '15', exact: true }).click();
	for (let i = 0; i < 8; i++) await p.getByRole('button', { name: 'Öka Orientering' }).click();
	await expect(p.getByText('→ 16 p')).toBeVisible();
	await shot(p, 'mal');
	await p.getByRole('button', { name: 'Spara 51 p' }).click();
	await expect(p.getByText('Sparat!')).toBeVisible();
	await expect.poll(async () => (await scoresFor(127, 'Mål')).length, { timeout: 15_000 }).toBe(4);
	const rows = await scoresFor(127, 'Mål');
	expect(rows.map((r) => r.points).sort((a, b) => a - b)).toEqual([0, 15, 16, 20]);
	expect(await statusOf(127)).toBe('finished'); // C10: AUTO_ON_SCAN sets I mål
	await c.close();
});

test('6: start & mål desk advances a patrol to I mål', async ({ browser }) => {
	const secret = await createInvite(null);
	const c = await browser.newContext({ viewport: { width: 1194, height: 834 } });
	const p = await c.newPage();
	await join(p, secret, 'Per');
	await expect(p).toHaveURL(new RegExp(`/f/${SLUG}/desk$`));
	await expect(p.getByTestId('row-108')).toBeVisible();
	await p.getByLabel('Patrullnummer').fill('108');
	await p.getByRole('button', { name: 'Registrera' }).click();
	await expect(p.getByTestId('last-scan')).toContainText('PÅ BANAN');
	await p.getByLabel('Patrullnummer').fill('108');
	await p.getByRole('button', { name: 'Registrera' }).click();
	await expect(p.getByTestId('last-scan')).toContainText('I MÅL');
	await expect(p.getByTestId('last-scan')).toContainText('108 · Bävrarna');
	await expect(p.getByTestId('row-108').getByRole('radio', { name: 'I mål' })).toHaveAttribute('aria-checked', 'true');
	await expect.poll(() => statusOf(108), { timeout: 15_000 }).toBe('finished');
	const events =
		await sql`select status from status_event where patrol_id = (select id from patrol where number = 108 and competition_id = (select id from competition where slug = ${SLUG})) order by at`;
	expect(events.map((e) => e.status)).toEqual(['active', 'finished']);
	await shot(p, 'desk');
	await c.close();
});

test('7: HQ disconnects a phone, and a new code disconnects the phones that joined with the old one', async ({ browser }) => {
	const [k6] = await sql`select s.id from station s join competition c on c.id = s.competition_id where c.slug = ${SLUG} and s.name = 'Första hjälpen'`;
	const phone = async (name: string) => {
		const c = await browser.newContext({ viewport: { width: 390, height: 844 } });
		const p = await c.newPage();
		await join(p, await createInvite('Första hjälpen'), name);
		await expect(p.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 15_000 });
		return { c, p };
	};
	const cutOff = async (p: Page) => {
		await p.reload();
		await expect(p.getByText('Telefonen är inte längre kopplad till kontrollen. Skanna inbjudan igen.').first()).toBeVisible({ timeout: 15_000 });
	};
	const lisa = await phone('Lisa');
	const hqCtx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	const hq = await hqCtx.newPage();
	await hq.goto('/login');
	await hq.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await hq.waitForURL(/\/admin/);

	// 1. One phone, from the Telefoner list.
	await hq.goto(`/admin/${SLUG}/invites?s=${k6.id}`);
	const row = hq.getByTestId('phone').filter({ hasText: 'Lisa' });
	await expect(row).toBeVisible();
	await shot(hq, 'phones');
	// The confirmation needs the page to be hydrated: click until it appears.
	await expect(async () => {
		if (!(await row.getByRole('button', { name: 'Ja, koppla från Lisa' }).count())) await row.getByRole('button', { name: 'Koppla från Lisa' }).click();
		await expect(row.getByRole('button', { name: 'Ja, koppla från Lisa' })).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 15_000 });
	await row.getByRole('button', { name: 'Ja, koppla från Lisa' }).click();
	await expect(hq.getByTestId('phone').filter({ hasText: 'Lisa' })).toHaveCount(0);
	await cutOff(lisa.p);

	// 2. "Skapa ny kod": every phone that joined with an older code is cut off.
	const olle = await phone('Olle');
	await hq.goto(`/admin/${SLUG}/invites?s=${k6.id}`);
	await hq
		.getByRole('button', { name: /Skapa ny kod/ })
		.first()
		.click();
	const confirm = hq.getByRole('button', { name: 'Ja, skapa ny kod' });
	if (await confirm.count()) await confirm.click();
	await expect(hq.getByTestId('phone').filter({ hasText: 'Olle' })).toContainText('Gammal kod');
	await cutOff(olle.p);

	for (const x of [lisa, olle]) await x.c.close();
	await hqCtx.close();
});

test('8: "Ta bort tävlingen från telefonen" leaves nothing about the competition on the phone', async ({ browser }) => {
	const c = await browser.newContext({ viewport: { width: 390, height: 844 } });
	const p = await c.newPage();
	await join(p, await createInvite('Första hjälpen'), 'Kim');
	await expect(p.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 15_000 });
	const counts = () =>
		p.evaluate(
			(slug) =>
				new Promise<Record<string, number>>((resolve) => {
					const req = indexedDB.open('st-field');
					req.onsuccess = () => {
						const db = req.result;
						const stores = ['grants', 'packs', 'outbox', 'scores', 'statuses', 'reads'];
						const tx = db.transaction(stores, 'readonly');
						const out: Record<string, number> = {};
						let left = stores.length;
						for (const s of stores) {
							const all = tx.objectStore(s).getAll();
							all.onsuccess = () => {
								out[s] = (all.result as { slug?: string }[]).filter((r) => r.slug === slug).length;
								if (--left === 0) resolve(out);
							};
						}
					};
				}),
			SLUG
		);
	expect((await counts()).packs).toBe(1);
	await p.getByRole('link', { name: 'Logg' }).click();
	await p.getByRole('button', { name: 'Ta bort tävlingen från telefonen' }).click();
	await expect(p.getByText('Allt är skickat.')).toBeVisible();
	await shot(p, 'forget');
	await p.getByRole('button', { name: 'Ja, ta bort' }).click();
	await p.waitForURL((u) => u.pathname === '/');
	expect(await counts()).toEqual({ grants: 0, packs: 0, outbox: 0, scores: 0, statuses: 0, reads: 0 });
	await c.close();
});

test.describe('a conflict between two phones', () => {
	const STATION = 'Första hjälpen';
	let anna: Page;
	let erik: Page;
	let cia: Page;
	let hq: Page;

	/** Joins a phone whose clock can be moved: `__skew` ms are added to what the app believes the time is. */
	const phone = async (browser: Browser, name: string, station = STATION) => {
		const p = await (await browser.newContext({ viewport: { width: 390, height: 844 } })).newPage();
		await p.addInitScript(() => {
			const now = Date.now.bind(Date);
			const w = window as unknown as { __skew: number };
			w.__skew = 0;
			Date.now = () => now() + w.__skew;
		});
		await join(p, await createInvite(station), name);
		await expect(p.getByTestId('sync-pill')).toContainText('Synkad');
		return p;
	};
	const skew = (p: Page, ms: number) => p.evaluate((v) => void ((window as unknown as { __skew: number }).__skew = v), ms);
	const banner = (p: Page) => p.getByTestId('conflict-banner');
	const panel = (p: Page, nr: number) => p.getByRole('region', { name: new RegExp(`^Konflikt om ${nr} `) });
	/** Whatever stands above the score page: its button is on the screen, and the points do not cover the style points. */
	const fits = async (p: Page) => {
		await expect(p.locator('button.save')).toBeInViewport({ ratio: 1 });
		const last = (await p.getByRole('button', { name: '20', exact: true }).boundingBox())!;
		const style = (await p.getByRole('heading', { name: /^Stilpoäng/ }).boundingBox())!;
		expect(last.y + last.height).toBeLessThanOrEqual(style.y);
	};
	const card = (nr: number, p = hq) => p.getByTestId('conflict').filter({ hasText: String(nr) });
	const home = (p: Page) => p.getByRole('link', { name: 'Kontroll', exact: true }).click();
	const points = async (nr: number) => (await scoresFor(nr, STATION)).filter((s) => s.state === 'active').map((s) => s.points);
	const reports = async (nr: number, name: string) =>
		sql<{ state: string; points: number; note: string | null; reported_at: Date }[]>`
			select r.state, r.points, r.note, r.reported_at from report r join device d on d.id = r.device_id
			where r.patrol_id = ${await patrolId(nr)} and d.display_name = ${name}`;
	const hhmm = (d: Date) => d.toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' });
	const done = async (p: Page) => {
		await p.getByRole('link', { name: 'Skanna nästa patrull' }).click();
		await p.getByRole('link', { name: 'Stäng' }).click();
	};
	const online = async (p: Page) => {
		await p.context().setOffline(false);
		await p.evaluate(() => dispatchEvent(new Event('online')));
	};
	/** Anna reports 12; Erik, without coverage and seven minutes earlier, 7. Both end up on Kontroll. */
	const conflictOn = async (nr: number) => {
		await erik.context().setOffline(true);
		await scoreK6(anna, nr, 12, 2);
		await expect.poll(() => points(nr), { timeout: 20_000 }).toEqual([12]);
		await done(anna);
		await skew(erik, -7 * 60_000);
		await scoreK6(erik, nr, 7, 2);
		await done(erik);
		await skew(erik, 0);
		await online(erik);
		for (const p of [anna, erik]) await expect(banner(p)).toContainText(`Konflikt om ${nr} `, { timeout: 30_000 });
		expect(await points(nr)).toEqual([12]);
	};

	test.beforeAll(async ({ browser }) => {
		test.setTimeout(120_000);
		await clearScores([119, 136, 141], STATION);
		[anna, erik, cia] = [await phone(browser, 'Anna Först'), await phone(browser, 'Erik Sedan'), await phone(browser, 'Cia Utanför')];
		// Visit the pages once while online (the dev server serves route chunks lazily; a build precaches them).
		for (const p of [anna, erik]) {
			await p.getByRole('link', { name: 'Logg' }).click();
			await home(p);
		}
		await scoreK6(erik, 119, 10, 2);
		await done(erik);
		hq = await (await browser.newContext({ viewport: { width: 1200, height: 900 } })).newPage();
		await login(hq);
	});
	test.afterAll(async () => {
		for (const p of [anna, erik, cia, hq]) await p?.context().close();
	});

	test('both are told and see both reports; a comment written offline reaches HQ; a withdrawal ends it', async () => {
		await conflictOn(136);
		await expect(erik.getByTestId('sync-pill')).toContainText('Konflikt');
		await expect(anna.getByTestId('sync-pill')).toContainText('Konflikt');
		// The banner takes its room from the page: the tab bar is still on the screen, and nobody lost focus.
		await expect(anna.getByRole('navigation', { name: 'Huvudmeny' })).toBeInViewport({ ratio: 1 });
		await expect(banner(anna)).toHaveAttribute('role', 'status');
		await expect(banner(anna).getByRole('link')).not.toBeFocused();
		await shot(anna, 'conflict-banner');
		// Also while a score is entered.
		await pickByNumber(anna, 141);
		await anna.getByRole('button', { name: 'Ja, sätt poäng' }).click();
		await expect(banner(anna)).toContainText('Konflikt om 136 ');
		await fits(anna);
		await shot(anna, 'conflict-banner-score');
		await anna.getByRole('link', { name: 'Tillbaka' }).click();
		await anna.getByRole('link', { name: 'Stäng' }).click();

		const made = (await reports(136, 'Erik Sedan'))[0].reported_at;
		expect(Date.now() - made.getTime()).toBeGreaterThan(6 * 60_000);
		for (const [p, me, other] of [
			[anna, ['12 + 2', (await reports(136, 'Anna Först'))[0].reported_at], ['Erik Sedan', '7 + 2', made]],
			[erik, ['7 + 2', made], ['Anna Först', '12 + 2', (await reports(136, 'Anna Först'))[0].reported_at]]
		] as [Page, [string, Date], [string, string, Date]][]) {
			await banner(p).getByRole('link').click();
			await expect(panel(p, 136)).toBeFocused();
			await expect(panel(p, 136)).toBeInViewport();
			const row = panel(p, 136).getByTestId('conflict-report');
			await expect(row).toHaveCount(2);
			await expect(row.nth(0)).toContainText('Du');
			await expect(row.nth(0)).toContainText(me[0]);
			await expect(row.nth(0)).toContainText(`Rapporterade ${hhmm(me[1])}`);
			await expect(row.nth(1)).toContainText(other[0]);
			await expect(row.nth(1)).toContainText(other[1]);
			await expect(row.nth(1)).toContainText(`Rapporterade ${hhmm(other[2])}`);
		}
		await shot(anna, 'conflict-log-first');
		await shot(erik, 'conflict-log-second');
		// Again from the log itself, with a search that hides it.
		await anna.getByLabel('Sök patrull').fill('zzz');
		await expect(panel(anna, 136)).toHaveCount(0);
		await banner(anna).getByRole('link').press('Enter');
		await expect(panel(anna, 136)).toBeFocused();

		// Cia has no report in it: no banner, and nothing about it in what her phone was sent.
		await expect.poll(() => packOf(cia).then((x) => x.scores.some((s) => s.by === 'Anna Först')), { timeout: 30_000 }).toBe(true);
		expect((await packOf(cia)).conflicts).toEqual([]);
		await expect(banner(cia)).toBeEmpty();

		await hq.goto(`/admin/${SLUG}/conflicts`);
		const report = (name: string) => card(136).getByTestId('report').filter({ hasText: name });
		await expect(card(136).getByTestId('report')).toHaveCount(2);
		await expect(report('Anna Först').getByText('Gäller nu')).toBeVisible();
		await expect(report('Erik Sedan').getByText('Gäller nu')).toHaveCount(0);

		// Written without coverage; a sync does not touch the open editor.
		await panel(anna, 136).getByRole('button', { name: 'Skriv en kommentar till ledningen' }).click();
		const field = panel(anna, 136).getByLabel('Kommentar till ledningen');
		await expect(field).toBeFocused();
		await field.fill('Jag såg numret på västen');
		const { cursor } = await packOf(anna);
		await scoreK6(cia, 119, 10, 2); // something new for Anna's phone to fetch
		await done(cia);
		await expect.poll(() => packOf(anna).then((x) => x.cursor), { timeout: 30_000 }).toBeGreaterThan(cursor);
		await expect(field).toHaveValue('Jag såg numret på västen');
		await expect(field).toBeFocused();
		await anna.context().setOffline(true);
		await panel(anna, 136).getByRole('button', { name: 'Spara kommentaren' }).click();
		await expect(panel(anna, 136).getByTestId('own-comment')).toContainText('väntar på att skickas');
		await expect(panel(anna, 136).getByRole('button', { name: 'Ändra kommentaren' })).toBeFocused();
		expect((await reports(136, 'Anna Först'))[0].note).toBeNull();
		await online(anna);
		await expect(report('Anna Först')).toContainText('Kommentar: Jag såg numret på västen', { timeout: 20_000 });
		await expect(report('Erik Sedan')).not.toContainText('Kommentar');
		await expect(panel(anna, 136).getByTestId('own-comment')).toContainText('skickad');
		expect(await points(136)).toEqual([12]);
		await shot(hq, 'conflict-hq');
		await hq.setViewportSize({ width: 390, height: 844 });
		expect(await hq.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
		await hq.screenshot({ path: 'e2e/screenshots/field-conflict-hq-phone.png', fullPage: true });
		await hq.setViewportSize({ width: 1200, height: 900 });

		// Erik had the wrong patrol and takes his report back: nobody has to decide.
		await expect(erik.getByText('Jag såg numret på västen')).toHaveCount(0);
		await panel(erik, 136).getByRole('button', { name: 'Ta tillbaka min rapport' }).click();
		await panel(erik, 136).getByRole('button', { name: 'Ja, ta tillbaka' }).click();
		await expect(banner(erik)).toBeEmpty();
		await expect(card(136)).toHaveCount(0, { timeout: 20_000 });
		await expect(banner(anna)).toBeEmpty({ timeout: 30_000 });
		await expect(panel(anna, 136)).toHaveCount(0);
		expect(await points(136)).toEqual([12]);
		for (const p of [anna, erik]) await home(p);
	});

	test('HQ decides from a page opened before a comment was written, and both banners go away', async () => {
		await conflictOn(141);
		// A second one: still one banner. Cia agrees with Erik there, so she is part of it too.
		await scoreK6(anna, 119, 11, 2);
		await done(anna);
		for (const p of [anna, erik]) await expect(banner(p)).toContainText('2 konflikter.', { timeout: 30_000 });
		await expect(banner(cia)).toContainText('Konflikt om 119 ', { timeout: 30_000 });
		await anna.getByRole('link', { name: 'Logg' }).click();
		await panel(anna, 119).getByRole('button', { name: 'Ta tillbaka min rapport' }).click();
		await panel(anna, 119).getByRole('button', { name: 'Ja, ta tillbaka' }).click();
		await expect(banner(anna)).toContainText('Konflikt om 141 ');
		await expect(banner(erik)).toContainText('Konflikt om 141 ', { timeout: 30_000 });
		await expect(banner(cia)).toBeEmpty({ timeout: 30_000 });

		// This page gets no live updates, so it is as old as when it was opened.
		const old = await hq.context().newPage();
		await old.route(/\/live(\?|$)|\/events/, (r) => r.abort());
		await old.goto(`/admin/${SLUG}/conflicts`);
		await expect(card(141, old)).toBeVisible();
		await banner(erik).getByRole('link').click();
		await panel(erik, 141).getByRole('button', { name: 'Skriv en kommentar till ledningen' }).click();
		await erik.getByLabel('Kommentar till ledningen').fill('Säker på siffrorna');
		await erik.getByRole('button', { name: 'Spara kommentaren' }).click();
		await expect.poll(async () => (await reports(141, 'Erik Sedan'))[0].note, { timeout: 20_000 }).toBe('Säker på siffrorna');
		await expect(card(141, old)).not.toContainText('Säker på siffrorna');

		// Erik is changing his comment when HQ decides: what he has written stays.
		await panel(erik, 141).getByRole('button', { name: 'Ändra kommentaren' }).click();
		await erik.getByLabel('Kommentar till ledningen').fill('Säker på siffrorna, tror jag');
		await card(141, old).getByTestId('report').filter({ hasText: 'Erik Sedan' }).getByRole('button', { name: 'Använd den här rapporten' }).click();
		await expect(old.getByText('Rapporten används.')).toBeVisible();
		await expect(card(141, old)).toHaveCount(0);
		expect(await points(141)).toEqual([7]);
		for (const p of [anna, erik]) await expect(banner(p)).toBeEmpty({ timeout: 30_000 });
		await expect(erik.getByText('Konflikten är över.')).toBeVisible();
		await expect(erik.getByLabel('Kommentar till ledningen')).toHaveValue('Säker på siffrorna, tror jag');
		await expect(erik.getByLabel('Kommentar till ledningen')).toBeFocused();
		await erik.getByRole('button', { name: 'Spara kommentaren' }).click();
		await expect.poll(async () => (await reports(141, 'Erik Sedan'))[0].note, { timeout: 20_000 }).toBe('Säker på siffrorna, tror jag');
		expect(await points(141)).toEqual([7]);
		await expect(erik.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 30_000 });
		await old.close();
		for (const p of [anna, erik]) await home(p);
	});

	test('a patrol that is already reported: by me, three choices; by somebody else, none to withdraw', async () => {
		// By somebody else: Anna reported 136 in the first test.
		await pickByNumber(cia, 136);
		const theirs = cia.getByRole('dialog');
		await expect(theirs).toContainText('av Anna Först: 12 + 2 p');
		await expect(theirs).toContainText('ledningen avgör');
		await expect(theirs.getByRole('button')).toHaveText(['Rapportera ändå', 'Avbryt']);
		await shot(cia, 'already-other');
		await theirs.getByRole('button', { name: 'Rapportera ändå' }).click();
		await expect(cia.getByText(/Redan rapporterad .* av Anna Först: 12 \+ 2 p/)).toBeVisible();
		await expect(cia.getByRole('button', { name: 'Välj poäng' })).toBeDisabled(); // nothing copied from Anna

		// By me, without coverage: the whole way.
		await anna.context().setOffline(true);
		await pickByNumber(anna, 136);
		const mine = anna.getByRole('dialog');
		await expect(mine).toHaveAccessibleDescription(/Du har redan rapporterat patrullen \d\d:\d\d: 12 \+ 2 p\. Den rapporten, eller den du är på väg att göra/);
		await expect(mine.getByRole('button', { name: 'Ändra poäng' })).toBeFocused();
		await shot(anna, 'already-mine');
		await anna.keyboard.press('Escape');
		await expect(mine).toHaveCount(0);
		await expect(anna.getByRole('tab', { name: 'Nummer' })).toBeFocused();
		await anna.getByRole('button', { name: /^136/ }).click();
		await mine.getByRole('button', { name: 'Fel patrull nu' }).click();
		await expect(anna.getByTestId('typed')).toHaveText('_');

		for (const d of '136') await anna.getByRole('button', { name: d, exact: true }).click();
		await anna.getByRole('button', { name: /^136/ }).click();
		await mine.getByRole('button', { name: 'Ändra poäng' }).click();
		await expect(anna.getByText(/Ändrar din rapport från \d\d:\d\d/)).toBeVisible();
		await expect(anna.getByRole('button', { name: 'Spara 12 + 2 = 14 p' })).toBeEnabled();
		await anna.getByRole('link', { name: 'Tillbaka' }).click();
		await anna.getByRole('tab', { name: 'Nummer' }).click();
		for (const d of '136') await anna.getByRole('button', { name: d, exact: true }).click();
		await anna.getByRole('button', { name: /^136/ }).click();
		await mine.getByRole('button', { name: 'Den förra var fel patrull' }).click();
		await expect(anna).toHaveURL(/\/score\/136$/);
		await expect(anna.getByRole('button', { name: 'Välj poäng' })).toBeDisabled();
		await expect(anna.getByText(/Ändrar din rapport|Redan rapporterad/)).toHaveCount(0);
		await anna.getByRole('link', { name: 'Tillbaka' }).click();
		await online(anna);
		await expect.poll(() => points(136), { timeout: 20_000 }).toEqual([]);
		expect((await reports(136, 'Anna Först')).map((r) => r.state)).toEqual(['withdrawn']);
		await anna.getByRole('link', { name: 'Stäng' }).click();
	});

	/** HQ types a score on the patrol's page. */
	const correct = async (nr: number, station: RegExp, item: number, points: number, style?: number) => {
		await hq.goto(`/admin/${SLUG}/patrol/${nr}`);
		const form = hq.locator('form').filter({ hasText: 'Anledning' }).nth(item);
		await expect(async () => {
			if (!(await form.count())) await hq.getByRole('button', { name: station }).click();
			await expect(form).toBeVisible({ timeout: 1000 });
		}).toPass({ timeout: 15_000 });
		await form
			.locator('label.chip', { hasText: new RegExp(`^\\s*${points}\\s*$`) })
			.first()
			.click();
		if (style !== undefined) await form.locator(`label.chip:has(input[name=style][value="${style}"])`).click();
		await form.getByRole('button', { name: 'Spara ändring' }).click();
		await expect(hq.getByText('Ändringen är sparad.')).toBeVisible();
	};
	const revoke = (name: string) => sql`update device set revoked_at = now() where display_name = ${name}`;
	const LOST = 'Telefonen är inte längre kopplad till kontrollen. Skanna inbjudan igen.';
	const packStored = (p: Page) =>
		p.evaluate(async (slug) => {
			const db = await new Promise<IDBDatabase>((resolve) => {
				const req = indexedDB.open('st-field');
				req.onsuccess = () => resolve(req.result);
			});
			return new Promise<boolean>((resolve) => {
				const row = db.transaction('packs').objectStore('packs').get(slug);
				row.onsuccess = () => resolve(row.result !== undefined);
			});
		}, SLUG);

	test('a conflict that comes while a score is entered moves nothing, and the banner is there afterwards; three phones, and what HQ sees when the first withdraws', async () => {
		test.setTimeout(180_000);
		await clearScores([136], STATION);
		await cia.goto(`/f/${SLUG}`);
		await scoreK6(anna, 136, 12, 2);
		await expect.poll(() => points(136), { timeout: 20_000 }).toEqual([12]);
		await done(anna);
		await pickByNumber(anna, 128);
		await anna.getByRole('button', { name: /Rapportera ändå|sätt poäng/ }).click();
		await anna.getByRole('button', { name: '17', exact: true }).click();
		await anna.getByRole('button', { name: '+ Anteckning (valfritt)' }).click();
		const note = anna.getByLabel('Anteckning');
		await note.fill('Halvvägs');
		await expect(banner(anna)).toBeEmpty();
		const pad = anna.getByRole('button', { name: '17', exact: true });
		const before = await pad.boundingBox();
		const told = anna.waitForResponse(async (res) => res.url().includes('/snapshot') && !!(await res.json().catch(() => null))?.conflicts?.length, {
			timeout: 40_000
		});
		await scoreK6(erik, 136, 7, 2);
		await done(erik);
		await told;
		await anna.waitForTimeout(1000); // the phone knows now: time to store and show it
		await expect(banner(anna)).toBeEmpty();
		expect(await pad.boundingBox()).toEqual(before);
		await expect(note).toBeFocused();
		await expect(note).toHaveValue('Halvvägs');
		await expect(anna.getByRole('button', { name: '17', exact: true })).toHaveAttribute('aria-pressed', 'true');
		await expect(anna).toHaveURL(/\/score\/128$/);
		await anna.getByRole('link', { name: 'Tillbaka' }).click();
		await expect(banner(anna)).toContainText('Konflikt om 136 ');
		await anna.getByRole('link', { name: 'Stäng' }).click();

		await scoreK6(cia, 136, 5, 2);
		await done(cia);
		await hq.goto(`/admin/${SLUG}/conflicts`);
		const now = (name: string) => card(136).getByTestId('report').filter({ hasText: name }).getByText('Gäller nu');
		await expect(card(136).getByTestId('report')).toHaveCount(3, { timeout: 20_000 });
		await expect(now('Anna Först')).toHaveCount(1);
		await expect(now('Erik Sedan')).toHaveCount(0);

		// The sheet covers the banner: its link can't be reached, but the region it is announced in is still live.
		await banner(anna).getByRole('link').click();
		await expect(panel(anna, 136)).toContainText('Annars avgör ledningen vilken som gäller, och en kommentar kan hjälpa dem.');
		await home(anna);
		await pickByNumber(anna, 141);
		await expect(banner(anna).locator('a')).toHaveAttribute('inert', '');
		expect(await banner(anna).evaluate((el) => !!el.closest('[inert]'))).toBe(false);
		await anna.keyboard.press('Escape');
		await expect(banner(anna).locator('a')).not.toHaveAttribute('inert', '');
		// On a very short screen all of the camera page can be reached.
		await anna.getByRole('tab', { name: 'Kamera' }).click();
		await anna.setViewportSize({ width: 375, height: 553 });
		await shot(anna, 'conflict-banner-camera-short');
		await anna.setViewportSize({ width: 375, height: 440 });
		const area = anna.locator('.cam-area');
		// The area itself scrolls, inside the screen, and not a page that is cut off below it.
		expect(await area.evaluate((el) => el.scrollHeight > el.clientHeight && el.getBoundingClientRect().bottom <= innerHeight)).toBe(true);
		expect(await area.evaluate((el) => el.firstElementChild!.getBoundingClientRect().top - el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(0);
		await anna.getByRole('button', { name: 'Skriv numret i stället' }).scrollIntoViewIfNeeded();
		await expect(anna.getByRole('button', { name: 'Skriv numret i stället' })).toBeInViewport({ ratio: 1 });
		await anna.setViewportSize({ width: 390, height: 844 });
		await anna.getByRole('link', { name: 'Stäng' }).click();

		// Anna withdraws in the middle of a comment: the comment goes too, and she is told where she is.
		await banner(anna).getByRole('link').click();
		await panel(anna, 136).getByRole('button', { name: 'Skriv en kommentar till ledningen' }).click();
		await expect(panel(anna, 136)).not.toContainText('en kommentar kan hjälpa dem');
		await anna.getByLabel('Kommentar till ledningen').fill('Kanske fel');
		await panel(anna, 136).getByRole('button', { name: 'Ta tillbaka min rapport' }).click();
		await expect(anna.getByTestId('log-said')).toBeEmpty();
		await panel(anna, 136).getByRole('button', { name: 'Ja, ta tillbaka' }).click();
		await expect(anna.getByTestId('log-said')).toHaveText('Rapporten är tillbakatagen.');
		await expect(anna.getByRole('button', { name: / 136 / })).toBeFocused();
		await expect(anna.getByLabel('Kommentar till ledningen')).toHaveCount(0);
		await expect(anna.getByText('Konflikten är över')).toHaveCount(0);
		await expect(now('Erik Sedan')).toHaveCount(1, { timeout: 20_000 });
		await expect(now('Anna Först')).toHaveCount(0);
		await expect(now('Cia Utanför')).toHaveCount(0);
		await shot(hq, 'conflict-hq-moved');

		// Cia stands in the panel when a sync takes it away: the focus goes to the patrol's row.
		await banner(cia).getByRole('link').click();
		await panel(cia, 136).getByRole('button', { name: 'Ta tillbaka min rapport' }).focus();
		await banner(erik).getByRole('link').click();
		await panel(erik, 136).getByRole('button', { name: 'Ta tillbaka min rapport' }).click();
		await panel(erik, 136).getByRole('button', { name: 'Ja, ta tillbaka' }).click();
		await expect(panel(cia, 136)).toHaveCount(0, { timeout: 30_000 });
		await expect(cia.getByRole('button', { name: / 136 / })).toBeFocused();
		for (const p of [anna, erik, cia]) await home(p);
	});

	test("against HQ's own score nothing is said about other reports; a comment with no conflict left waits without counting as a report", async () => {
		test.setTimeout(180_000);
		await correct(136, /^K6 /, 0, 9, 2);
		await expect.poll(() => points(136)).toEqual([9]);
		await scoreK6(cia, 136, 4, 2);
		await done(cia);
		await expect(banner(cia)).toContainText('Konflikt om 136 ', { timeout: 30_000 });
		await banner(cia).getByRole('link').click();
		await expect(panel(cia, 136)).toContainText('din rapport skiljer sig från poängen som gäller nu.');
		await expect(panel(cia, 136)).not.toContainText('rapporterna är olika');
		await expect(panel(cia, 136).getByTestId('score-now')).toContainText(/Poäng nu: 9 \+ 2 \(Tävlingsledningen\)/);
		await shot(cia, 'conflict-hq-score');

		// HQ keeps its score while Cia is writing; she saves the comment without coverage.
		await panel(cia, 136).getByRole('button', { name: 'Skriv en kommentar till ledningen' }).click();
		await cia.getByLabel('Kommentar till ledningen').fill('Jag stod närmast');
		await hq.goto(`/admin/${SLUG}/conflicts`);
		await card(136).getByRole('button', { name: 'Behåll' }).click();
		await expect(banner(cia)).toBeEmpty({ timeout: 30_000 });
		await expect(cia.getByText('Konflikten är över. Du kan ändå spara kommentaren på din rapport.')).toBeVisible();
		await cia.context().setOffline(true);
		await cia.getByRole('button', { name: 'Spara kommentaren' }).click();
		await expect(cia.getByTestId('sync-pill')).toHaveText('Kommentar väntar på täckning');
		await expect(cia.getByText('Kommentar väntar · Inget går förlorat')).toBeVisible();
		await cia.getByRole('button', { name: 'Ta bort tävlingen från telefonen' }).click();
		await expect(cia.getByRole('alertdialog')).toContainText('En kommentar är inte skickad och försvinner.');
		await cia.getByRole('button', { name: 'Avbryt' }).click();
		await home(cia);
		await scoreK6(cia, 128, 12, 4);
		await done(cia);
		await cia.getByRole('link', { name: 'Logg' }).click();
		await cia.getByRole('button', { name: 'Ta bort tävlingen från telefonen' }).click();
		await expect(cia.getByRole('alertdialog')).toContainText('1 rapport och 1 kommentar är inte skickade och försvinner.');
		await cia.getByRole('button', { name: 'Avbryt' }).click();
		await online(cia);
		await expect.poll(async () => (await reports(136, 'Cia Utanför'))[0].note, { timeout: 20_000 }).toBe('Jag stod närmast');
		await expect(cia.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 20_000 });
		await home(cia);
	});

	test('HQ typed one of a station\'s scores: "Gäller nu" is per item, and HQ\'s score is shown as its own', async ({ browser }) => {
		test.setTimeout(180_000);
		await clearScores([137], 'Mål');
		const [mia, tor] = [await phone(browser, 'Mia Mål', 'Mål'), await phone(browser, 'Tor Mål', 'Mål')];
		const goal = async (p: Page, skill: number, found: number) => {
			await pickByNumber(p, 137);
			await p.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }).click();
			await p.getByRole('button', { name: 'Oöppnat · 20 p' }).click();
			await p.getByRole('button', { name: String(skill), exact: true }).click();
			for (let i = 0; i < found; i++) await p.getByRole('button', { name: 'Öka Orientering' }).click();
			await p.locator('button.save').click();
			await expect(p.getByText('Sparat!')).toBeVisible();
			await done(p);
		};
		await goal(mia, 15, 8);
		await expect.poll(async () => (await scoresFor(137, 'Mål')).length, { timeout: 20_000 }).toBe(4);
		await correct(137, /^K14 /, 2, 3);
		await goal(tor, 3, 6);
		await hq.goto(`/admin/${SLUG}/conflicts`);
		const report = card(137).getByTestId('report').filter({ hasText: 'Mia Mål' });
		await expect(report.getByText('Gäller nu')).toHaveCount(3, { timeout: 20_000 });
		await expect(report.locator('.head').getByText('Gäller nu')).toHaveCount(0);
		await expect(report.locator('dl > div').filter({ hasText: 'Händighet' })).not.toContainText('Gäller nu');
		const typed = card(137).getByTestId('current-score');
		await expect(typed.locator('dl > div')).toHaveCount(1);
		await expect(typed).toContainText(/Händighet\s*Satt av ledningen\s*Gäller nu\s*3/);
		await expect(typed.getByRole('button')).toHaveCount(0);
		await shot(hq, 'conflict-hq-per-item');
		for (const p of [mia, tor]) await p.context().close();
	});

	test('conflicts at another station: the log leads to them', async ({ browser }) => {
		const p = await phone(browser, 'Tove Tvåstation');
		// An invitation is for one station. Phones with several exist, so give this one's stored pack a second.
		const other = (
			await sql`select s.id, i.id as item from station s join score_item i on i.station_id = s.id join competition c on c.id = s.competition_id
			where c.slug = ${SLUG} and s.name <> ${STATION} and i.mode = 'RANGE' and s.name <> 'Mål' order by s.sort limit 1`
		)[0];
		await p.context().setOffline(true);
		await p.evaluate(
			async ({ slug, station, item, patrols }) => {
				const db = await new Promise<IDBDatabase>((resolve) => {
					const req = indexedDB.open('st-field');
					req.onsuccess = () => resolve(req.result);
				});
				const tx = db.transaction(['packs', 'scores'], 'readwrite');
				const packs = tx.objectStore('packs');
				const get = packs.get(slug);
				get.onsuccess = () => {
					const row = get.result;
					const at = new Date().toISOString();
					row.cursor = 1e9; // nothing newer to fetch
					row.pack.myStationIds.push(station);
					row.pack.items.push({ ...row.pack.items[0], id: item, stationId: station, name: 'Annat' });
					row.pack.conflicts = patrols.map((patrolId: string) => ({
						patrolId,
						stationId: station,
						own: { at, note: null, values: [{ itemId: item, points: 6, stylePoints: 1 }] },
						others: [{ by: 'Någon Annan', at, values: [{ itemId: item, points: 3, stylePoints: 1 }] }]
					}));
					packs.put(row);
					for (const patrolId of patrols) {
						const raw = { value: 6, style: 1 };
						const server = { points: 6, stylePoints: 1, raw, state: 'active', version: 1, at, by: 'Tove Tvåstation', mine: true, fromMe: true };
						const key = `${slug}|${patrolId}|${item}`;
						tx.objectStore('scores').put({ key, slug, patrolId, itemId: item, server, local: null, conflict: null, problem: null });
					}
				};
				await new Promise<void>((resolve) => (tx.oncomplete = () => resolve()));
			},
			{ slug: SLUG, station: other.id as string, item: other.item as string, patrols: [await patrolId(119), await patrolId(141)] }
		);
		await p.context().setOffline(false);
		await p.reload();
		await expect(banner(p)).toContainText('2 konflikter.');
		await p.getByRole('link', { name: 'Logg' }).click();
		const link = p.getByTestId('conflicts-elsewhere');
		await expect(link).toContainText('2 konflikter på K');
		await shot(p, 'conflicts-elsewhere');
		await link.click();
		await expect(panel(p, 119)).toBeFocused();
		await expect(panel(p, 141)).toBeVisible();
		await expect(link).toHaveCount(0);
		await p.context().close();
	});

	test('disconnected by HQ while online: what was entered stays and is said not to be saved; otherwise the ordinary page', async ({ browser }) => {
		test.setTimeout(180_000);
		const names = ['Tuva Halvvägs', 'Moa Tom', 'Pia Klar', 'Kaj Kommentar'];
		const [half, empty, saved, writing] = await Promise.all(names.map((n) => phone(browser, n)));
		await scoreK6(writing, 119, 3, 2);
		await done(writing);
		await expect(banner(writing)).toContainText('Konflikt om 119 ', { timeout: 30_000 });
		await banner(writing).getByRole('link').click();
		await writing.getByRole('button', { name: 'Skriv en kommentar till ledningen' }).click();
		await writing.getByLabel('Kommentar till ledningen').fill('Det var rätt patrull');
		for (const p of [half, empty]) {
			await pickByNumber(p, 141);
			await p.getByRole('button', { name: /Rapportera ändå|sätt poäng/ }).click();
		}
		await half.getByRole('button', { name: '17', exact: true }).click();
		await scoreK6(saved, 141, 7, 2);
		await expect.poll(() => reports(141, 'Pia Klar').then((r) => r.length), { timeout: 20_000 }).toBe(1);
		for (const n of names) await revoke(n);

		// Before any tap on "Spara", with half of the score entered.
		await expect(half.getByTestId('save-failed')).toContainText('Rapporten är INTE sparad.', { timeout: 30_000 });
		await expect(half.getByText(LOST)).toBeVisible();
		await expect.poll(() => packStored(half)).toBe(false);
		await expect(half.getByRole('button', { name: '17', exact: true })).toHaveAttribute('aria-pressed', 'true');
		await half.getByRole('button', { name: 'Stil 3' }).click();
		const save = half.getByRole('button', { name: 'Spara 17 + 3 = 20 p' });
		await save.click();
		await expect(save).toBeEnabled();
		await expect(half.getByTestId('save-failed')).toContainText('Rapporten är INTE sparad.');
		await expect(half.getByText('Sparat!')).toHaveCount(0);
		await fits(half);
		await shot(half, 'save-failed-revoked');
		expect(await packStored(half)).toBe(false);
		expect(await reports(141, 'Tuva Halvvägs')).toHaveLength(0);
		// Left: the patrols are gone from the memory too.
		await half.getByRole('link', { name: 'Tillbaka' }).click();
		await expect(half.getByRole('heading', { name: 'Hämtar kontrollen…' })).toBeVisible();

		await expect(empty.getByRole('heading', { name: 'Hämtar kontrollen…' })).toBeVisible({ timeout: 30_000 });
		await expect(empty.getByText(LOST)).toBeVisible();
		await expect(empty.getByText('INTE sparad')).toHaveCount(0);

		await expect(saved.getByText(LOST)).toBeVisible({ timeout: 30_000 });
		await expect(saved.getByText('Sparat!')).toBeVisible();
		await expect(saved.getByText('INTE sparad')).toHaveCount(0);

		await expect(writing.getByTestId('save-failed')).toContainText('Kommentaren är INTE sparad.', { timeout: 30_000 });
		await expect(writing.getByLabel('Kommentar till ledningen')).toHaveValue('Det var rätt patrull');
		await writing.getByRole('button', { name: 'Spara kommentaren' }).click();
		await expect(writing.getByTestId('save-failed')).toBeVisible();
		await expect(writing.getByLabel('Kommentar till ledningen')).toHaveValue('Det var rätt patrull');
		await expect(writing.getByText(/01:00|Konflikten är över|ingen rapport kvar/)).toHaveCount(0);
		await expect(writing.getByTestId('sync-119')).toHaveCount(0); // no tick for a report that is not there
		await shot(writing, 'comment-failed-revoked');
		await writing.getByRole('button', { name: 'Avbryt' }).click();
		await expect(writing.getByRole('heading', { name: 'Hämtar kontrollen…' })).toBeVisible();
		for (const p of [half, empty, saved, writing]) await p.context().close();
	});

	test('a link to a patrol opens it once, not again when it is closed', async () => {
		await anna.goto(`/f/${SLUG}/scan?nr=141`);
		const sheet = anna.getByRole('dialog');
		await sheet.getByRole('button', { name: 'Fel patrull nu' }).click();
		await expect(sheet).toHaveCount(0);
		await expect(anna.getByRole('tab', { name: 'Nummer' })).toHaveAttribute('aria-selected', 'true');
		await anna.waitForTimeout(500);
		await expect(sheet).toHaveCount(0);
	});

	test('a report that cannot be saved says so, and what was entered stays', async ({ browser }) => {
		const p = await phone(browser, 'Nils Avstängd');
		await pickByNumber(p, 119);
		await p.getByRole('button', { name: 'Rapportera ändå' }).click();
		await p.getByRole('button', { name: '17', exact: true }).click();
		await p.getByRole('button', { name: 'Stil 3' }).click();
		// The phone has just lost its access, and the page has not heard of it yet.
		await p.context().setOffline(true);
		await p.evaluate(
			(slug) =>
				new Promise<void>((resolve) => {
					const req = indexedDB.open('st-field');
					req.onsuccess = () => {
						const tx = req.result.transaction('packs', 'readwrite');
						tx.objectStore('packs').delete(slug);
						tx.oncomplete = () => resolve();
					};
				}),
			SLUG
		);
		const save = p.getByRole('button', { name: 'Spara 17 + 3 = 20 p' });
		await save.click();
		await expect(p.getByTestId('save-failed')).toContainText('Rapporten är INTE sparad.');
		await expect(p.getByText('Sparat!')).toHaveCount(0);
		// Now it hears: the page and the entries are still there, with what to do.
		await sql`update device set revoked_at = now() where display_name = 'Nils Avstängd'`;
		await online(p);
		await expect(p.getByText('Telefonen är inte längre kopplad till kontrollen. Skanna inbjudan igen.')).toBeVisible({ timeout: 20_000 });
		await expect(p.getByTestId('save-failed')).toContainText('Skriv upp poängen, skanna inbjudan igen');
		await expect(save).toBeEnabled();
		await fits(p);
		await shot(p, 'save-failed');
		await save.click();
		await expect(p.getByTestId('save-failed')).toBeVisible();
		await expect(save).toBeEnabled();
		expect(await reports(119, 'Nils Avstängd')).toHaveLength(0);
		await p.context().close();
	});
});
