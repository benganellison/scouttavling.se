/**
 * Recorded UAT of the features (ADR-0015), for the README and docs/FEATURES.md: human pace, Swedish
 * captions and a visible tap marker. Every new feature gets one. Run on demand; the assertions check
 * that the screen shows what the caption says, and the ordinary tests check the rules.
 *
 *   cd apps/web && npm run db:reset && ORIGIN=http://localhost:5210 npx vite build
 *   PORT=5210 ORIGIN=http://localhost:5210 DEV_LOGIN=1 GRANT_SIGNING_KEY="$(cat .dev-grant-key.pem)" \
 *     node --env-file=.env build/index.js > .uat-server.log 2>&1 & echo $! > .uat-server.pid
 *   npx playwright test -c e2e/demo.config.ts
 *   kill $(cat .uat-server.pid)
 *
 * Raw videos land in e2e/demo-results/<name>/, caption timings in e2e/demo-results/captions.json, and
 * the moment each recording first shows a real page in e2e/demo-results/ready.json (the cut starts there,
 * so no blank first frame).
 * Then: node scripts/demo-cut.ts  → e2e/demo-results/final/*.mp4 (captions burned in a band below).
 * All data is invented.
 */
import { test, expect, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { SLUG, clearScores, compId, createInvite, scoresFor, setStatus, sql } from './field-db.ts';
import { showOrgNo } from '../src/lib/identityNumbers.ts';
import { inventedOrgNo } from '../src/lib/server/testing/inventedOrgNo.ts';

const BASE = 'http://localhost:5210';
const OUT = 'e2e/demo-results';
mkdirSync(OUT, { recursive: true });

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };
const STAGE = { width: 1600, height: 900 };
/** Clip 5's desktop parts: 1280×800 scales to the 1152×720 cut with readable text. */
const DESK5 = { width: 1280, height: 800 };

const timing: Record<string, number> = {};
/** Absolute time (ms) when a recording first shows a real, painted page. */
const ready: Record<string, number> = {};
const open: BrowserContext[] = [];

/** Tap marker: an orange ring wherever the "finger" presses. Captions are NOT drawn in the page
 *  (they would cover the UI); they are logged with timestamps and burned into a band under the
 *  video by scripts/demo-cut.ts. */
const tapMarker = () => {
	const install = () => {
		if (document.getElementById('__tapstyle')) return;
		const style = document.createElement('style');
		style.id = '__tapstyle';
		style.textContent = `.__tap{position:fixed;z-index:2147483646;pointer-events:none;width:44px;height:44px;margin:-22px 0 0 -22px;
  border-radius:50%;border:4px solid #F26B2A;background:rgba(242,107,42,.25);animation:__tap .6s ease-out forwards}
@keyframes __tap{from{transform:scale(.4);opacity:1}to{transform:scale(1.4);opacity:0}}`;
		document.head.appendChild(style);
		addEventListener(
			'pointerdown',
			(e) => {
				const t = document.createElement('div');
				t.className = '__tap';
				t.style.left = `${e.clientX}px`;
				t.style.top = `${e.clientY}px`;
				document.body.appendChild(t);
				setTimeout(() => t.remove(), 700);
			},
			true
		);
	};
	if (document.readyState === 'loading') addEventListener('DOMContentLoaded', install);
	else install();
};

/** Caption log per recording: seconds from the recording start. */
interface Cap {
	start: number;
	end: number | null;
	text: string;
}
const captions: Record<string, Cap[]> = {};
const actorOf = new Map<Page, string>();

async function actor(browser: Browser, name: string, viewport: { width: number; height: number }, touch = false) {
	const ctx = await browser.newContext({
		viewport,
		locale: 'sv-SE',
		timezoneId: 'Europe/Stockholm',
		baseURL: BASE,
		isMobile: touch && viewport.width < 600,
		hasTouch: touch,
		recordVideo: { dir: `${OUT}/${name}`, size: viewport }
	});
	await ctx.addInitScript(tapMarker);
	open.push(ctx);
	const page = await ctx.newPage();
	timing[name] = Date.now();
	captions[name] = [];
	actorOf.set(page, name);
	return { ctx, page };
}

async function signIn(p: Page, who: string) {
	await p.goto('/login');
	await p.getByRole('button', { name: new RegExp(`Logga in som ${who}`) }).click();
	await p.waitForURL(/\/admin$/);
}
const middle = (l: ReturnType<Page['getByRole']>) => l.evaluate((el) => el.scrollIntoView({ block: 'center' }));

const now = (page: Page) => (Date.now() - timing[actorOf.get(page)!]) / 1000;
/** Marks the first frame worth showing (call once the first real page is on screen). */
async function shown(page: Page) {
	await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))));
	ready[actorOf.get(page)!] ??= Date.now() + 250;
}
function closeOpen(page: Page) {
	const list = captions[actorOf.get(page)!];
	const last = list.at(-1);
	if (last && last.end === null) last.end = now(page);
}
/** Show a caption (burned in later) and leave time to read it (≈ 1.2 s + 55 ms per character). */
async function say(page: Page, text: string, extra = 0) {
	closeOpen(page);
	captions[actorOf.get(page)!].push({ start: now(page), end: null, text });
	await page.waitForTimeout(1200 + text.length * 55 + extra);
}
async function hush(page: Page) {
	closeOpen(page);
}
const pause = (page: Page, ms = 1300) => page.waitForTimeout(ms);
async function tap(page: Page, locator: ReturnType<Page['getByRole']>, after = 900) {
	await locator.click();
	await page.waitForTimeout(after);
}

async function join(p: Page, secret: string, name: string) {
	await p.goto(`/j/${secret}`);
	await shown(p);
	await say(p, 'Funktionären skannar kontrollens QR-kod. Inget konto, inget lösenord.');
	await p.getByLabel('Vad heter du?').pressSequentially(name, { delay: 140 });
	await pause(p, 700);
	await tap(p, p.getByRole('button', { name: 'Öppna min kontroll' }), 600);
}

async function pickPatrol(p: Page, nr: number, caption: string) {
	await say(p, caption);
	await tap(p, p.getByRole('link', { name: /Skanna patrull/ }), 250);
	await tap(p, p.getByRole('tab', { name: 'Nummer' }), 600);
	for (const d of String(nr)) await tap(p, p.getByRole('button', { name: d, exact: true }), 450);
	await tap(p, p.getByRole('button', { name: new RegExp(`^${nr}`) }), 1000);
}

async function score(p: Page, points: number, style: number) {
	await tap(p, p.getByRole('button', { name: 'Ja, sätt poäng' }), 800);
	await tap(p, p.getByRole('button', { name: String(points), exact: true }), 700);
	await tap(p, p.getByRole('button', { name: `Stil ${style}` }), 900);
	await tap(p, p.getByRole('button', { name: `Spara ${points} + ${style} = ${points + style} p` }), 600);
	await expect(p.getByText('Sparat!')).toBeVisible();
}

async function home(p: Page) {
	await tap(p, p.getByRole('link', { name: 'Skanna nästa patrull' }), 500);
	await tap(p, p.getByRole('link', { name: 'Stäng' }), 800);
}

test.describe.configure({ mode: 'serial' });

test.afterEach(async () => {
	for (const c of open.splice(0)) await c.close().catch(() => undefined);
	// Merged into the existing files, so one clip can be re-recorded alone (--grep 05).
	for (const [file, data] of [
		['timing', timing],
		['captions', captions],
		['ready', ready]
	] as const) {
		const path = `${OUT}/${file}.json`;
		const prev = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {};
		writeFileSync(path, JSON.stringify({ ...prev, ...data }, null, 2));
	}
});
test.afterAll(async () => {
	await sql.end();
});

test('01 funktionär, även utan täckning', async ({ browser }) => {
	await clearScores([104, 108], 'Repstegen');
	const { page, ctx } = await actor(browser, 'demo-01-funktionar', PHONE, true);
	await join(page, await createInvite('Repstegen'), 'Anna');
	await expect(page.getByTestId('sync-pill')).toContainText('Synkad');
	await say(page, 'Överst tävlingens egen logga. Startsidan visar vilka patruller som väntas, och om allt är skickat.');

	await pickPatrol(page, 104, 'Kameran läser patrullpasset, eller så knappar man in numret.');
	await say(page, 'Rätt patrull? Tryck ”Ja, sätt poäng”.');
	await tap(page, page.getByRole('button', { name: 'Ja, sätt poäng' }), 600);
	await say(page, 'Stora knappar som går att träffa med kalla fingrar.');
	await tap(page, page.getByRole('button', { name: '17', exact: true }), 700);
	await tap(page, page.getByRole('button', { name: 'Stil 3' }), 700);
	await say(page, 'Spara-knappen visar summan innan man trycker.');
	await tap(page, page.getByRole('button', { name: 'Spara 17 + 3 = 20 p' }), 600);
	await expect(page.getByText('Sparat!')).toBeVisible();
	await say(page, 'Sparat! Fel patrull eller fel siffra? Ångra i tio sekunder.');
	await home(page);

	await ctx.setOffline(true);
	await say(page, 'Nu försvinner täckningen, som ofta i skogen…');
	await pickPatrol(page, 108, 'Funktionären fortsätter som vanligt med nästa patrull.');
	await score(page, 12, 4);
	await say(page, 'Poängen sparas i telefonen.');
	await home(page);
	await expect(page.getByTestId('sync-pill')).toContainText('väntar', { timeout: 20_000 });
	await say(page, 'Den orange markeringen visar att en rapport väntar på täckning.', 500);

	await page.reload();
	await expect(page.getByRole('heading', { name: 'K8 · Repstegen' })).toBeVisible({ timeout: 20_000 });
	await say(page, 'Telefonen startas om utan täckning, och appen fungerar ändå.');
	await tap(page, page.getByRole('link', { name: 'Logg' }), 800);
	await say(page, 'Loggen visar vad som är skickat och vad som väntar.');

	await ctx.setOffline(false);
	await page.evaluate(() => dispatchEvent(new Event('online')));
	await say(page, 'Täckningen kommer tillbaka…');
	await expect(page.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 30_000 });
	await say(page, '…och allt skickas automatiskt. Inget gick förlorat.', 800);
	await hush(page);
	await pause(page, 600);
});

test('02 ledningscentralen live', async ({ browser }) => {
	await clearScores([137], 'Repstegen');
	const { page: hq } = await actor(browser, 'demo-02-hq', DESKTOP);
	const { page: ph } = await actor(browser, 'demo-02-phone', PHONE, true);
	// HQ logs in while the phone joins.
	await hq.goto('/login');
	await hq.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await hq.waitForURL(/\/admin$/);
	await hq.goto(`/admin/${SLUG}/live`);
	await expect(hq.getByTestId('live-status')).toHaveAttribute('data-status', 'open', { timeout: 15_000 });
	await ph.goto(`/j/${await createInvite('Repstegen')}`);
	await ph.getByLabel('Vad heter du?').fill('Omar');
	await ph.getByRole('button', { name: 'Öppna min kontroll' }).click();
	await expect(ph.getByRole('heading', { name: 'K8 · Repstegen' })).toBeVisible();
	// Both start at the same moment (side by side in the cut): once HQ and the phone are ready.
	await shown(ph);
	ready['demo-02-hq'] = ready['demo-02-phone'];

	await say(hq, 'Ledningscentralen: alla kontroller, larm och de senaste rapporterna.');
	await say(ph, 'Samtidigt ute i skogen: funktionären på K8 Repstegen.', -1500);
	await pickPatrol(ph, 137, 'Patrull 137 kommer fram.');
	await score(ph, 17, 3);
	const feed = hq.getByTestId('feed').locator('li').first();
	await expect(feed).toContainText('137 Hackspettarna', { timeout: 20_000 });
	await say(hq, 'Rapporten dyker upp direkt, utan att ladda om sidan.', 800);
	await home(ph);

	await hq.goto(`/admin/${SLUG}/patrol/137`);
	await expect(hq.getByRole('heading', { name: 'Hackspettarna' })).toBeVisible();
	await say(hq, 'Fel siffra på protokollet? Ledningen rättar poängen…');
	await expect(async () => {
		if (!(await hq.locator('form.item').count())) await hq.locator('button.cell[data-code="K8"]').click();
		await expect(hq.locator('form.item').first()).toBeVisible({ timeout: 1000 });
	}).toPass({ timeout: 15_000 });
	const form = hq.locator('form.item').first();
	await pause(hq, 900);
	await form
		.locator('label.chip', { hasText: /^\s*16\s*$/ })
		.first()
		.click();
	await pause(hq, 700);
	await form.getByLabel('Anledning').pressSequentially('fel siffra på lappen', { delay: 70 });
	await pause(hq, 600);
	await form.getByRole('button', { name: 'Spara ändring' }).click();
	await expect(hq.getByTestId('timeline')).toContainText('var 17 + 3 → 16 + 3');
	await say(hq, '…och historiken visar vem som ändrade, från vad, och varför.', 600);

	await hq.getByRole('navigation', { name: 'Tävlingsmeny' }).getByRole('link', { name: 'Meddelanden' }).click();
	await hq.waitForLoadState('networkidle');
	await say(hq, 'Ett meddelande till alla funktionärer:');
	await hq.getByLabel('Rubrik').pressSequentially('Fika vid Mål kl 14', { delay: 60 });
	await hq.getByRole('textbox', { name: 'Meddelande' }).pressSequentially('Kanelbullar finns vid målet.', { delay: 45 });
	await pause(hq, 700);
	await hq.getByRole('button', { name: 'Skicka meddelande' }).click();
	const sent = hq.getByTestId('sent-message').first();
	await expect(sent).toContainText(/0 av \d+/);
	await expect(ph.getByText('Nytt från tävlingsledningen:')).toBeVisible({ timeout: 30_000 });
	await say(ph, 'Meddelandet syns direkt i telefonen.');
	await tap(ph, ph.getByRole('navigation', { name: 'Huvudmeny' }).getByRole('link', { name: /Meddelanden/ }), 700);
	await tap(ph, ph.getByRole('button', { name: /Fika vid Mål kl 14/ }), 600);
	await expect(sent).toContainText(/1 av \d+/, { timeout: 20_000 });
	await say(hq, 'Ledningen ser hur många som har läst det.', 1200);
	await hush(hq);
	await hush(ph);
	await pause(hq, 500);
});

test('03 mål med flera delar', async ({ browser }) => {
	await clearScores([119], 'Mål');
	await setStatus(119, 'active');
	const { page } = await actor(browser, 'demo-03-mal', PHONE, true);
	await join(page, await createInvite('Mål'), 'Lena');
	await expect(page.getByRole('heading', { name: 'K14 · Mål' })).toBeVisible();
	await pickPatrol(page, 119, 'I mål redovisas flera saker. En skanning räcker.');
	await tap(page, page.getByRole('button', { name: 'Ja, sätt poäng' }), 800);
	await say(page, 'Alla delar på samma skärm. Målgången registreras automatiskt.');
	await say(page, 'Nödbrevet: oöppnat ger 20 poäng.');
	await tap(page, page.getByRole('button', { name: 'Oöppnat · 20 p' }), 900);
	await say(page, 'Händighet: 0–20.');
	await tap(page, page.getByRole('button', { name: '14', exact: true }), 900);
	await say(page, 'Orientering: antal hittade skärmar × 2.');
	for (let i = 0; i < 7; i++) await tap(page, page.getByRole('button', { name: 'Öka Orientering' }), 300);
	await pause(page, 900);
	await say(page, 'Ett tryck sparar allt.');
	await tap(page, page.getByRole('button', { name: 'Spara 48 p' }), 600);
	await expect(page.getByText('Sparat!')).toBeVisible();
	await say(page, 'Klart: patrullen är i mål med alla delar rapporterade.', 800);
	await hush(page);
	await pause(page, 500);
});

test('04 prisutdelning', async ({ browser }) => {
	const { page } = await actor(browser, 'demo-04-prisutdelning', STAGE);
	await page.goto('/login');
	await page.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await page.waitForURL(/\/admin$/);
	await page.goto(`/r/${SLUG}/ceremony`);
	await page.getByRole('link', { name: /Upptäckare/ }).click();
	await expect(page.getByTestId('reveal-card')).toContainText('Strax dags');
	await shown(page);
	await say(page, 'Prisutdelning på storbild: placeringarna avslöjas en i taget.');
	await hush(page);
	for (let i = 0; i < 12; i++) {
		if (await page.getByRole('button', { name: 'Avslöja vinnaren' }).isVisible()) break;
		await page.keyboard.press('ArrowRight');
		await pause(page, 2600);
	}
	await say(page, 'Lika poäng ger delad plats, med förklaring på skärmen.', 400);
	await hush(page);
	await page.getByRole('button', { name: 'Avslöja vinnaren' }).click();
	await expect(page.getByTestId('reveal-name')).toHaveText('Ugglorna');
	await pause(page, 4000);
});

test('05 tävlingens eget utseende', async ({ browser }) => {
	// The patrol's own links (pass and follow page) for patrol 112, as after a registration.
	const sha = (t: string) => createHash('sha256').update(t).digest('base64url');
	const tokenM = 'demoManageToken0123456';
	const tokenF = 'demoFollowToken0123456';
	await sql`update patrol set manage_token_hash = ${sha(tokenM)}, follow_token_hash = ${sha(tokenF)} where competition_id = ${await compId()} and number = 112`;

	// The organiser: Inställningar → Utseende, then the public page on a big screen.
	const { page: org } = await actor(browser, 'demo-05-utseende', DESK5);
	await org.goto('/login');
	await org.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await org.waitForURL(/\/admin$/);
	await org.goto(`/admin/${SLUG}/settings#utseende`);
	const look = org.locator('#utseende');
	await expect(look.getByRole('heading', { name: 'Utseende' })).toBeVisible();
	await look.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	await shown(org);
	await say(org, 'Under Inställningar, Utseende: tävlingens egen logga, omslagsbild och färg.');
	// (Instant scrolls: smooth scrolling costs a lot of video bytes.)
	const swatch = (name: string) => look.getByRole('button', { name }).first();
	await say(org, 'Färgen väljs bland Scouternas profilfärger. Vi provar Äventyrarorange.', -600);
	await tap(org, swatch('Äventyrarorange'), 700);
	await expect(org.locator('input[name=accentColor]')).toHaveValue('#e95f13');
	await org.getByTestId('preview-public').evaluate((el) => el.scrollIntoView({ block: 'center' }));
	await say(org, 'Förhandsvisningen visar direkt hur tävlingssidan och telefonen ser ut.', 600);
	await look.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	await pause(org, 500);
	// GökOpen 2027 inherits Upptäckarblå from the series: "Standard" goes back to inheriting it.
	await tap(org, look.getByRole('button', { name: /^Seriens färg \(standard\)/ }), 600);
	await expect(org.locator('input[name=accentColor]')).toHaveValue('');
	await say(org, 'Tillbaka till seriens färg, Upptäckarblå. Sidhuvuden och knappar är alltid Scoutblå.');

	await org.goto(`/t/${SLUG}`);
	await expect(org.getByTestId('cover')).toBeVisible();
	await say(org, 'Tävlingssidan: omslagsbilden, tävlingens logga och färgen som rand.', 400);
	await org.evaluate(() => scrollTo({ top: document.body.scrollHeight }));
	const sender = org.getByRole('contentinfo', { name: 'Avsändare' });
	await expect(sender.locator('img[alt="Granlidens scoutkår"]')).toBeVisible();
	await pause(org, 900);
	await say(org, 'I sidfoten: arrangörens logga, med Scouterna som tydlig avsändare.', 600);
	await hush(org);
	await pause(org, 400);
	await org.context().close(); // ends this recording here (the clip plays the parts one after another)

	// The same look on a phone: registration, the patrol pass, the follow page and live results.
	const { page: ph } = await actor(browser, 'demo-05-telefon', PHONE, true);
	await ph.goto(`/t/${SLUG}`);
	await expect(ph.getByTestId('cover')).toBeVisible();
	await shown(ph);
	await say(ph, 'I telefonen har tävlingssidan samma utseende.');
	await tap(ph, ph.getByRole('link', { name: 'Anmäl en patrull' }), 900);
	await say(ph, 'Anmälan: varje klass har sin färg.');
	await ph.getByLabel('Patrullens namn').pressSequentially('Trastarna', { delay: 120 });
	await pause(ph, 500);
	const option = ph.locator('label.option').nth(1);
	await option.scrollIntoViewIfNeeded();
	await tap(ph, option, 900);

	await ph.goto(`/m/${tokenM}`);
	await expect(ph.getByTestId('patrol-pass')).toBeVisible();
	await say(ph, 'Patrullpasset med QR-kod, under tävlingens logga.');
	await ph.goto(`/folj/${tokenF}`);
	await expect(ph.getByTestId('follow-summary')).toBeVisible();
	await say(ph, 'Föräldrar följer patrullen på följ-sidan.');
	await ph.goto(`/r/${SLUG}`);
	await expect(ph.getByTestId('public-list')).toBeVisible();
	await say(ph, 'Liveresultat: klasserna känns igen på sina färger.');
	await tap(ph, ph.getByRole('button', { name: /Upptäckare/ }), 900);
	await tap(ph, ph.getByRole('button', { name: /Äventyrare/ }), 1200);
	await hush(ph);
	await pause(ph, 300);
	await ph.context().close();

	// Printed scorecards carry the event logo too.
	const { page: pr } = await actor(browser, 'demo-05-utskrift', DESK5);
	await pr.goto('/login');
	await pr.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await pr.waitForURL(/\/admin$/);
	await pr.goto(`/admin/${SLUG}/print/scorecards`);
	await expect(pr.getByTestId('print-event-logo').first()).toBeVisible();
	await shown(pr);
	await say(pr, 'Poängkorten skrivs ut med tävlingens logga och klassens färg.', 1200);
	await hush(pr);
	await pause(pr, 600);
});

// ---------- conflicts and station leads ----------

const CONFLICT_STATION = 'Första hjälpen';
/** Several recordings shown side by side start at the same moment. */
async function together(...pages: Page[]) {
	for (const p of pages) await shown(p);
	const at = Date.now() + 250;
	for (const p of pages) ready[actorOf.get(p)!] = at;
}
/** Joins without captions, before the clip starts. */
async function joined(p: Page, name: string, lead = false, link?: string) {
	await p.goto(link ?? `/j/${await createInvite(CONFLICT_STATION, lead)}`);
	await p.getByLabel('Vad heter du?').fill(name);
	await p.getByRole('button', { name: 'Öppna min kontroll' }).click();
	await expect(p.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 20_000 });
}
async function enter(p: Page, nr: number, points: number, style: number) {
	await tap(p, p.getByRole('link', { name: /Skanna patrull/ }), 250);
	await tap(p, p.getByRole('tab', { name: 'Nummer' }), 350);
	for (const d of String(nr)) await tap(p, p.getByRole('button', { name: d, exact: true }), 280);
	await tap(p, p.getByRole('button', { name: new RegExp(`^${nr}`) }), 900);
	await tap(p, p.getByRole('button', { name: /sätt poäng|Rapportera ändå/ }), 600);
	await tap(p, p.getByRole('button', { name: String(points), exact: true }), 450);
	await tap(p, p.getByRole('button', { name: `Stil ${style}` }), 450);
	await tap(p, p.locator('button.save'), 500);
	await expect(p.getByText('Sparat!')).toBeVisible();
	await home(p);
}
async function noConflicts(nrs: number[]) {
	await clearScores(nrs, CONFLICT_STATION);
	await sql`delete from conflict where competition_id = ${await compId()}`;
	// Phones from earlier clips must not count as this station's leads.
	await sql`update device set revoked_at = now() where competition_id = ${await compId()} and revoked_at is null`;
	await sql`update invite set revoked_at = now() where competition_id = ${await compId()} and revoked_at is null`;
}
async function loginHq(p: Page, path: string) {
	await p.goto('/login');
	await p.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await p.waitForURL(/\/admin$/);
	await p.goto(`/admin/${SLUG}/${path}`);
	await p.waitForLoadState('networkidle').catch(() => undefined);
}
const conflictBanner = (p: Page) => p.getByTestId('conflict-banner').getByRole('link');

test('06 när två rapporter skiljer sig', async ({ browser }) => {
	await noConflicts([128, 136]);
	const { page: anna } = await actor(browser, 'demo-06-anna', PHONE, true);
	const { page: erik } = await actor(browser, 'demo-06-erik', PHONE, true);
	await joined(anna, 'Anna');
	await joined(erik, 'Erik');
	await together(anna, erik);

	await say(anna, 'Anna och Erik är på samma kontroll. Anna rapporterar patrull 136.');
	await enter(anna, 136, 12, 2);
	await expect.poll(async () => (await scoresFor(136, CONFLICT_STATION)).length, { timeout: 20_000 }).toBe(1);
	await say(erik, 'Erik läser fel nummer och rapporterar också 136.');
	await enter(erik, 136, 7, 3);
	await expect(conflictBanner(erik)).toBeVisible({ timeout: 30_000 });
	await expect(conflictBanner(anna)).toBeVisible({ timeout: 30_000 });
	await say(erik, 'Rapporterna är olika. Inget skrivs över.');
	await say(anna, 'Båda får veta det, på alla sidor i appen.');
	await tap(anna, conflictBanner(anna), 900);
	await say(anna, 'Anna ser båda rapporterna och när de gjordes…');
	await tap(anna, anna.getByRole('button', { name: /^Skriv en kommentar/ }), 700);
	await anna.getByLabel(/^Kommentar till/).pressSequentially('Såg numret på västen', { delay: 60 });
	await tap(anna, anna.getByRole('button', { name: 'Spara kommentaren' }), 700);
	await say(anna, '…och skriver en kommentar till dem som avgör.');
	await tap(erik, conflictBanner(erik), 900);
	await say(erik, 'Erik ser att det var fel patrull och tar tillbaka sin rapport.');
	await tap(erik, erik.getByRole('button', { name: 'Ta tillbaka min rapport' }), 800);
	await tap(erik, erik.getByRole('button', { name: 'Ja, ta tillbaka' }), 700);
	await expect(conflictBanner(anna)).toHaveCount(0, { timeout: 30_000 });
	await say(anna, 'Konflikten är löst. Ingen annan behövde göra något.', 1000);
	await hush(anna);
	await hush(erik);
	await pause(anna, 500);
});

test('07 kontrollansvarig avgör', async ({ browser }) => {
	await noConflicts([128, 136]);
	const { page: hq } = await actor(browser, 'demo-07-hq', DESKTOP);
	const { page: lea } = await actor(browser, 'demo-07-lea', PHONE, true);
	const crew = await Promise.all([0, 1].map(async () => (await browser.newContext({ viewport: PHONE, baseURL: BASE, locale: 'sv-SE' })).newPage()));
	open.push(...crew.map((p) => p.context()));
	await loginHq(hq, 'conflicts');
	await joined(lea, 'Lea', true);
	await joined(crew[0], 'Anna');
	await joined(crew[1], 'Erik');
	await together(hq, lea);

	await say(lea, 'Lea är kontrollansvarig och gick med via en egen QR-kod.');
	const quick = async (p: Page, points: number) => {
		await p.goto(`/f/${SLUG}/score/136`);
		await p.getByRole('button', { name: String(points), exact: true }).click();
		await p.getByRole('button', { name: 'Stil 2' }).click();
		await p.locator('button.save').click();
		await expect(p.getByText('Sparat!')).toBeVisible();
	};
	await quick(crew[0], 12);
	await expect.poll(async () => (await scoresFor(136, CONFLICT_STATION)).length, { timeout: 20_000 }).toBe(1);
	await quick(crew[1], 7);
	const card = hq.getByTestId('conflict').filter({ hasText: '136' });
	await expect(card).toContainText('Väntar på kontrollansvarig', { timeout: 30_000 });
	await expect(conflictBanner(lea)).toBeVisible({ timeout: 30_000 });
	await say(hq, 'Två rapporter skiljer sig. Ledningen ser konflikten, men den väntar på kontrollansvarig.');
	await say(lea, 'Lea får veta det direkt, även om ingen av rapporterna är Leas.');
	await tap(lea, conflictBanner(lea), 1000);
	await say(lea, 'Lea jämför rapporterna och frågar de två.');
	await tap(lea, lea.getByRole('radio', { name: /^Anna/ }), 900);
	await tap(lea, lea.getByRole('button', { name: 'Använd den här rapporten' }), 700);
	await expect(lea.getByTestId('lead-result')).toContainText('Rapporten används.');
	await say(lea, 'Avgjort på plats.');
	await expect(card).toHaveCount(0, { timeout: 20_000 });
	await say(hq, 'Konflikten försvinner hos ledningen, som aldrig behövde göra något.', 600);

	await hq.goto(`/admin/${SLUG}/patrol/136`);
	await expect(hq.getByTestId('timeline')).toContainText('kontrollansvarig', { ignoreCase: true });
	await hq.getByTestId('timeline').scrollIntoViewIfNeeded();
	await say(hq, 'Historiken visar vem som avgjorde. Ledningen kan alltid ändra beslutet.', 1200);
	await hush(hq);
	await hush(lea);
	await pause(hq, 500);
});

test('08 rollen och larmet', async ({ browser }) => {
	await noConflicts([128, 136]);
	const { page: hq } = await actor(browser, 'demo-08-hq', DESK5);
	const crew = await Promise.all([0, 1].map(async () => (await browser.newContext({ viewport: PHONE, baseURL: BASE, locale: 'sv-SE' })).newPage()));
	open.push(...crew.map((p) => p.context()));
	const [st] = await sql`select id from station where competition_id = ${await compId()} and name = ${CONFLICT_STATION}`;
	await loginHq(hq, `invites?s=${st.id}`);
	await hq.getByRole('button', { name: 'Skapa inbjudan' }).click();
	const link = await hq.locator('#invlink').inputValue();
	await joined(crew[0], 'Anna', false, link);
	await joined(crew[1], 'Erik', false, link);
	await hq.goto(`/admin/${SLUG}/live`);
	await hq.waitForLoadState('networkidle').catch(() => undefined);
	await together(hq);
	await say(hq, 'Ledningscentralen. Kontrollen Första hjälpen har ingen kontrollansvarig.');
	for (const [p, points] of [
		[crew[0], 12],
		[crew[1], 7]
	] as const) {
		await p.goto(`/f/${SLUG}/score/136`);
		await p.getByRole('button', { name: String(points), exact: true }).click();
		await p.getByRole('button', { name: 'Stil 2' }).click();
		await p.locator('button.save').click();
		await expect
			.poll(async () => (await sql`select 1 from report r join device d on d.id = r.device_id where d.revoked_at is null`).length, { timeout: 20_000 })
			.toBeGreaterThan(p === crew[0] ? 0 : 1);
	}
	const alarm = hq.locator('.alarm.conflict');
	await expect(alarm).toHaveCount(1, { timeout: 30_000 });
	await alarm.scrollIntoViewIfNeeded();
	await say(hq, 'Två rapporter skiljer sig, och ingen på plats kan avgöra: larmet kommer direkt.', 600);
	await hq.goto(`/admin/${SLUG}/invites?s=${st.id}`);
	const give = hq.getByRole('button', { name: 'Gör till kontrollansvarig: Anna' });
	await give.scrollIntoViewIfNeeded();
	await say(hq, 'Ledningen ger rollen till en telefon som redan är med. Ingen ny kod behövs.');
	await tap(hq, give, 900);
	await expect(hq.getByRole('button', { name: 'Ta bort rollen kontrollansvarig från Anna' })).toBeVisible();
	await say(hq, 'Rollen gäller direkt, och kan tas bort lika snabbt.');
	await hq.goto(`/admin/${SLUG}/conflicts`);
	await expect(hq.getByTestId('conflict')).toContainText('Väntar på kontrollansvarig');
	await say(hq, 'Nu väntar konflikten på Anna. Larmet kommer om den är öppen i 15 minuter.', 600);
	await hq.goto(`/admin/${SLUG}/invites?s=${st.id}&kod=lead`);
	await say(hq, 'Den som ska vara kontrollansvarig från början får en egen kod.');
	await tap(hq, hq.getByRole('button', { name: 'Skapa kod för kontrollansvarig' }), 900);
	await expect(hq.locator('#invlink')).toBeVisible();
	await say(hq, 'Den skrivs ut på ett eget papper, skilt från den vanliga.', 1200);
	await hush(hq);
	await pause(hq, 500);
});

// ---------- the patrol leader ----------

test('09 patrulledaren', async ({ browser }) => {
	const PATROL = 'Hermelinerna';
	const IMPORTED = ['Tornfalkarna', 'Sparvhökarna'];
	await sql`delete from patrol where competition_id = ${await compId()} and name in ${sql([PATROL, ...IMPORTED])}`;
	const { page: hq } = await actor(browser, 'demo-09-hq', DESKTOP);
	const { page: ph } = await actor(browser, 'demo-09-phone', PHONE, true);
	const list = async () => {
		await hq.goto(`/admin/${SLUG}/patrols`);
		await hq.waitForLoadState('networkidle').catch(() => undefined);
	};
	/** The organiser's list, with the patrol searched for. */
	const contact = async (name: string) => {
		await list();
		await hq.getByLabel('Sök').fill(PATROL);
		await expect(hq.getByRole('row').filter({ hasText: PATROL })).toContainText(name);
	};
	const type = async (label: string, text: string) => {
		await ph.getByLabel(label, { exact: true }).fill('');
		await ph.getByLabel(label, { exact: true }).pressSequentially(text, { delay: 60 });
		await pause(ph, 250);
	};
	const next = () => tap(ph, ph.getByRole('button', { name: 'Nästa' }), 700);

	await loginHq(hq, 'patrols');
	await ph.goto(`/t/${SLUG}/anmal`);
	await ph.waitForLoadState('networkidle');
	await together(hq, ph);
	await say(hq, 'Till vänster arrangörens patrullista. Till höger anmäler en patrull sig i mobilen.', -1500);
	await say(ph, 'Först patrullens namn, kår och klass.', -500);
	await hush(hq);
	await type('Patrullens namn', PATROL);
	await type('Kår', 'Ekbackens scoutkår');
	await tap(ph, ph.locator('label.option').nth(1), 500);
	await next();

	await say(ph, 'Sedan scouterna.', -1000);
	await type('Förnamn scout 1', 'Alva');
	await type('Efternamn scout 1', 'Ek');
	await type('Förnamn scout 2', 'Noah');
	await type('Efternamn scout 2', 'Lind');
	await next();
	await expect(ph.getByText('Välj vem av scouterna som är patrulledare')).toBeVisible();
	await say(ph, 'En av dem måste vara patrulledare. Annars går det inte vidare.');
	await tap(ph, ph.getByRole('radio', { name: 'Patrulledare: Alva Ek' }), 900);
	await next();
	await say(ph, 'Är patrulledaren också kontaktperson räcker ett kryss.');
	await tap(ph, ph.getByRole('checkbox', { name: 'Samma som patrulledare' }), 800);
	await expect(ph.getByLabel('Namn', { exact: true })).toHaveCount(0);
	await expect(ph.getByTestId('contact-is-leader')).toHaveText('Alva Ek är kontaktperson.');
	await say(ph, 'Namnet behöver inte skrivas en gång till.');
	await type('Mobilnummer', '070-123 45 67');
	await type('E-post', 'alva@example.org');
	await tap(ph, ph.getByRole('button', { name: 'Skicka anmälan' }), 800);
	await expect(ph.getByTestId('confirmation')).toContainText(`${PATROL} är anmäld!`);
	await hush(ph);
	await contact('Alva Ek');
	await say(hq, 'Patrullen är anmäld, och Alva Ek står som kontakt.');

	await ph.goto(new URL((await ph.getByTestId('manage-link').getAttribute('href'))!).pathname);
	await ph.waitForLoadState('networkidle');
	const scouts = ph.getByRole('heading', { name: 'Scouter' });
	await scouts.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	await hush(hq);
	await say(ph, 'Patrullens egen länk. Efternamnet blev fel, så det rättas.');
	await type('Efternamn scout 1', 'Eklund');
	await tap(ph, ph.getByRole('button', { name: 'Spara ändringar' }), 700);
	await expect(ph.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	await hush(ph);
	await contact('Alva Eklund');
	await say(hq, 'Namnet finns på ett enda ställe. Kontakten heter nu också Alva Eklund.');

	await scouts.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	await hush(hq);
	await say(ph, 'Alva får förhinder och tas bort.', -600);
	await tap(ph, ph.getByRole('button', { name: 'Ta bort scout 1 (Alva)' }), 700);
	await tap(ph, ph.getByRole('button', { name: 'Spara ändringar' }), 700);
	await expect(ph.getByRole('alert')).toHaveText('Välj vem av scouterna som är patrulledare');
	await say(ph, 'Det går inte att spara förrän någon annan är patrulledare.');
	await tap(ph, ph.getByRole('radio', { name: 'Patrulledare: Noah Lind' }), 700);
	await expect(ph.getByTestId('check-contact')).toContainText('Kontaktpersonen är nu Noah Lind. Mobilnumret och e-postadressen är kvar');
	await ph.getByTestId('check-contact').evaluate((el) => el.scrollIntoView({ block: 'center' }));
	await say(ph, 'Noah blir också kontaktperson. Appen säger vad som är kvar från Alva.');
	await type('Mobilnummer', '070-765 43 21');
	await type('E-post', 'noah@example.org');
	await expect(ph.getByTestId('check-contact')).toHaveCount(0);
	await tap(ph, ph.getByRole('button', { name: 'Spara ändringar' }), 700);
	await expect(ph.getByRole('status').filter({ hasText: 'Sparat' })).toBeVisible();
	await hush(ph);
	await contact('Noah Lind');
	await expect(hq.getByRole('row').filter({ hasText: PATROL })).toContainText('070-765 43 21');
	await say(hq, 'Arrangören ser den nya kontakten och det nya numret.');
	await hush(hq);

	await hq.goto(`/admin/${SLUG}/import`);
	await hq.waitForLoadState('networkidle').catch(() => undefined);
	const csv = [
		'Patrullnamn;Klass;Kår;Patrulledare;Medlemmar',
		`${IMPORTED[0]};Spårare;Ekbackens scoutkår;Bo Påhittad;"Cleo Påhittad\nBo Påhittad"`,
		`${IMPORTED[1]};Spårare;Ekbackens scoutkår;Okänd Person;"Dan Påhittad\nEva Påhittad"`
	].join('\n');
	await hq.locator('input[type=file]').setInputFiles({ name: 'patruller.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf-8') });
	await say(hq, 'Patrulledaren kan också stå i en fil som importeras.');
	await tap(hq, hq.getByRole('button', { name: 'Granska', exact: true }), 700);
	await expect(hq.getByTestId('import-leaders')).toContainText('Patrulledaren i filen hittades inte bland medlemmarna: Sparvhökarna');
	await expect(hq.getByRole('row').filter({ hasText: IMPORTED[0] })).toContainText('Bo Påhittad');
	await say(hq, 'Granskningen säger till när namnet inte finns i patrullen. Patrullen importeras ändå…');
	await tap(hq, hq.getByRole('button', { name: /^Importera 2 patruller/ }), 700);
	await expect(hq.getByText('2 patruller importerade.')).toBeVisible();
	await hush(hq);
	await list();
	await hq.getByRole('link', { name: IMPORTED[1] }).click();
	const missing = hq.getByTestId('leader-missing');
	await expect(missing).toContainText('Patrulledare saknas');
	await missing.evaluate((el) => el.scrollIntoView({ block: 'center' }));
	await say(hq, '…och patrulledaren kan väljas senare.');
	await tap(hq, hq.getByRole('radio', { name: 'Patrulledare: Eva Påhittad' }), 900);
	await expect(missing).toHaveCount(0);
	await tap(hq, hq.getByRole('button', { name: 'Spara ändringar' }), 900);
	await expect(hq).toHaveURL(/saved=/);
	await hush(hq);
	await pause(hq, 900);
});

test('10 ta bort och återställ', async ({ browser }) => {
	const [NR, NEXT] = [123, 115];
	await noConflicts([NR]);
	// What clips 2 and 3 scored in the same class, or another patrol leads. The results are cached until something changes.
	await clearScores([137], 'Repstegen');
	await clearScores([119], 'Mål');
	await sql`insert into change_log (competition_id, kind) values (${await compId()}, 'patrol')`;
	await sql`update patrol set removed_at = null, removed_by = null, removed_via = null where competition_id = ${await compId()}`;
	const { page: hq } = await actor(browser, 'demo-10-hq', DESKTOP);
	const { page: ph, ctx } = await actor(browser, 'demo-10-phone', PHONE, true);
	const row = (nr: number) => hq.locator(`[data-testid=public-list] li[data-number="${nr}"]`);
	const total = async () => Number(await row(NR).locator('.total').textContent());
	const results = async () => {
		await hq.goto(`/r/${SLUG}`);
		await hq.waitForLoadState('networkidle').catch(() => undefined);
		await hq.getByRole('button', { name: 'Upptäckare' }).click();
	};
	const notice = ph.getByTestId('removed-notice');

	await loginHq(hq, 'patrols');
	// Borttagna says who removed the patrol: an invented name.
	const [me] = await sql`select id, name from app_user where member_no = '3000001'`;
	await sql`update app_user set name = 'Kim Testsson' where id = ${me.id}`;
	await results();
	await joined(ph, 'Anna');
	await together(hq, ph);
	await expect(row(NR)).toHaveAttribute('data-place', '1');
	const before = await total();
	await say(hq, `Till vänster resultaten. Ugglorna leder klassen Upptäckare med ${before} poäng.`);
	await ctx.setOffline(true);
	await hush(hq);
	await say(ph, 'Anna står på en kontroll utan täckning och rapporterar Ugglorna.', -800);
	await enter(ph, NR, 15, 2);
	await expect(ph.getByTestId('sync-pill')).toContainText('väntar', { timeout: 20_000 });
	await say(ph, 'Rapporten väntar i telefonen.');
	await hush(ph);

	await hq.goto(`/admin/${SLUG}/patrols/${NR}/edit`);
	await hq.waitForLoadState('networkidle').catch(() => undefined);
	const ask = hq.getByRole('button', { name: 'Ta bort patrull…' });
	await ask.evaluate((el) => el.scrollIntoView({ block: 'center' }));
	await expect(hq.getByText('Ändra hellre status till Återbud')).toBeVisible();
	await say(hq, 'En arrangör är på väg att ta bort fel patrull. Sidan påminner om Återbud.');
	await tap(hq, ask, 900);
	await tap(hq, hq.getByRole('button', { name: /^Ja, ta bort/ }), 900);
	await expect(hq.getByTestId('undo')).toContainText('Ugglorna');
	await say(hq, 'Patrullen är borttagen. ”Ångra” finns direkt, men misstaget märks inte än.');
	await results();
	await expect(row(NR)).toHaveCount(0);
	await expect(row(NEXT)).toHaveAttribute('data-place', '1');
	await say(hq, 'Ugglorna är borta ur resultaten, och Grävlingarna har första platsen.');

	await hush(hq);
	await ctx.setOffline(false);
	await ph.evaluate(() => dispatchEvent(new Event('online')));
	await expect(notice).toContainText(`Patrull ${NR} är borttagen ur tävlingen. Din rapport är sparad. Kontakta tävlingsledningen om det är fel.`, {
		timeout: 30_000
	});
	await say(ph, 'Täckningen är tillbaka. Patrullen är borttagen, men Annas rapport är sparad.');
	await say(ph, 'Anna ringer tävlingsledningen.');
	await hush(ph);

	await hq.goto(`/admin/${SLUG}/patrols`);
	await hq.waitForLoadState('networkidle').catch(() => undefined);
	await tap(hq, hq.getByRole('link', { name: 'Borttagna' }), 900);
	const item = hq.getByRole('article', { name: `Patrull ${NR} Ugglorna` });
	await expect(item).toContainText('1 rapport');
	await say(hq, 'Under Borttagna finns patrullen kvar, med poäng och rapporter.');
	await tap(hq, item.getByRole('button', { name: /^Återställ/ }), 700);
	await expect(hq.getByTestId('removal-answer')).toContainText(`Patrull ${NR} Ugglorna är återställd`);
	await say(hq, 'Ett tryck på Återställ, och patrullen är tillbaka.');
	await expect(notice).toBeEmpty({ timeout: 30_000 });
	await results();
	await expect(row(NR)).toHaveAttribute('data-place', '1');
	expect(await total()).toBe(before + 17);
	await say(hq, `Ugglorna är etta igen med sina ${before} poäng, och Annas 17 poäng räknas också.`, 600);
	await tap(ph, ph.getByRole('link', { name: 'Logg', exact: true }), 700);
	await expect(
		ph.locator(`[data-patrol="${(await sql`select id from patrol where competition_id = ${await compId()} and number = ${NR}`)[0].id}"]`)
	).toContainText('15 + 2');
	await say(ph, 'Patrullen är tillbaka i Annas telefon också.', 600);
	await hush(hq);
	await hush(ph);
	await pause(hq, 900);
	await sql`update app_user set name = ${me.name} where id = ${me.id}`;
});

// ---------- station signs and code sheets ----------

test('11 skyltar och koder', async ({ browser }) => {
	await noConflicts([128, 136]);
	const { page: hq } = await actor(browser, 'demo-11-hq', DESK5);
	const card = (name: string) => hq.getByRole('listitem').filter({ has: hq.getByRole('heading', { name, exact: true }) });
	const see = (l: ReturnType<Page['getByRole']>) => l.evaluate((el) => el.scrollIntoView({ block: 'start' }));
	const sign = hq.getByRole('region', { name: new RegExp(`^Skylt K\\d+ ${CONFLICT_STATION}$`) });
	const sheet = hq.getByRole('region', { name: new RegExp(`^Kod för funktionärer K\\d+ ${CONFLICT_STATION}$`) });

	await loginHq(hq, 'print');
	await shown(hq);
	await expect(card('Kontrollskyltar')).toContainText('att sätta upp på kontrollen');
	await expect(card('Koder för funktionärer')).toContainText('Ett eget papper per kontroll');
	await say(hq, 'Skyltarna och koderna för funktionärer skrivs ut var för sig.');
	await tap(hq, hq.getByRole('link', { name: 'Öppna kontrollskyltar' }), 900);
	await see(sign);
	await expect(sign.locator('.code')).toHaveText(/^K\d+$/);
	await expect(sign.locator('.qr')).toHaveCount(0);
	await say(hq, 'Skylten sätts upp på kontrollen: nummer och namn, stort och tydligt.', 600);
	await tap(hq, hq.getByRole('link', { name: '← Utskrifter' }), 700);
	await tap(hq, hq.getByRole('link', { name: 'Öppna koderna för funktionärer' }), 900);
	await expect(hq.getByText(/kontroller har ingen kod för funktionärer/)).toBeVisible();
	await say(hq, 'Koderna finns på egna papper. De som saknas skapas med ett tryck.');
	await tap(hq, hq.getByRole('button', { name: /^Skapa koder för/ }), 900);
	await see(sheet);
	await expect(sheet).toContainText('Sätt inte upp på kontrollen');
	await expect(sheet.locator('.qr svg')).toBeVisible();
	await say(hq, 'Papperet ges till dem som ska bemanna kontrollen, och ska inte sättas upp.', 600);
	await tap(hq, hq.getByRole('link', { name: '← Utskrifter' }), 700);
	const old = hq.getByTestId('old-signs');
	await old.evaluate((el) => el.scrollIntoView({ block: 'center' }));
	await expect(old).toContainText('Då slutar den gamla koden fungera');
	await say(hq, 'Finns det redan utskrivna skyltar med kod? Sidan berättar hur man byter dem.', 1000);
	await hush(hq);
	await pause(hq, 600);

	// The code on the sheet is the link on the invites page (checked by the ordinary tests).
	const [st] = await sql`select id from station where competition_id = ${await compId()} and name = ${CONFLICT_STATION}`;
	await hq.context().close();
	const other = await (await browser.newContext({ baseURL: BASE, locale: 'sv-SE' })).newPage();
	await loginHq(other, `invites?s=${st.id}`);
	const link = await other.locator('#invlink').inputValue();
	await other.context().close();
	const { page: ph } = await actor(browser, 'demo-11-phone', PHONE, true);
	await ph.goto(link);
	await expect(ph.getByText(CONFLICT_STATION).first()).toBeVisible();
	await shown(ph);
	await say(ph, 'Anna är funktionär och skannar koden på sitt papper.');
	await ph.getByLabel('Vad heter du?').pressSequentially('Anna', { delay: 140 });
	await pause(ph, 500);
	await tap(ph, ph.getByRole('button', { name: 'Öppna min kontroll' }), 600);
	await expect(ph.getByRole('heading', { name: new RegExp(`· ${CONFLICT_STATION}$`) })).toBeVisible({ timeout: 20_000 });
	await expect(ph.getByTestId('sync-pill')).toContainText('Synkad', { timeout: 20_000 });
	await say(ph, 'Rätt kontroll öppnas direkt, utan konto.', 800);
	await hush(ph);
	await pause(ph, 600);
});

// ---------- an organisation outside Scoutnet ----------

test('12 organisation utanför Scoutnet', async ({ browser }) => {
	const [ORGANISATION, NAME, AT] = ['Hittepåföreningen', 'Påhittsträffen 2027', 'pahittstraffen-2027'];
	const BENGT = '3000001';
	const KIM = '3000003';
	const ANNA = '3000002';
	const forgetEarlierRecordings = async () => {
		await sql`delete from competition where slug = ${AT}`;
		await sql`delete from organisation where name = ${ORGANISATION}`;
		await sql`delete from app_user where member_no in (${KIM}, ${ANNA})`;
		await sql`delete from site_admin where user_id = (select id from app_user where member_no = ${BENGT})`;
	};
	const type = (l: ReturnType<Page['getByRole']>, text: string) => l.pressSequentially(text, { delay: 55 });
	await forgetEarlierRecordings();

	const { page: admin } = await actor(browser, 'demo-12-admin', DESK5);
	await signIn(admin, 'Bengt');
	// The page says who added the representative: an invented name.
	const [me] = await sql`select id, name from app_user where member_no = ${BENGT}`;
	await sql`update app_user set name = 'Robin Testsson' where id = ${me.id}`;
	await sql`insert into site_admin (user_id, granted_by, reason) values (${me.id}, 'cli:demo', 'Inspelad demo')`;
	try {
		await admin.goto('/site-admin/o');
		await admin.waitForLoadState('networkidle').catch(() => undefined);
		await shown(admin);
		await expect(admin.getByRole('heading', { level: 1 })).toHaveText('Organisationer utanför Scoutnet');
		await say(admin, 'En förening som inte finns i Scoutnet kan också arrangera tävlingar.');
		await middle(admin.getByLabel('Första företrädarens medlemsnummer'));
		await say(admin, 'En plattformsadmin lägger till den, och någon som företräder den.', -1800);
		await type(admin.getByLabel('Organisationens namn'), ORGANISATION);
		await type(admin.getByLabel('Organisationsnummer'), showOrgNo(inventedOrgNo()));
		await type(admin.getByLabel('Första företrädarens medlemsnummer'), KIM);
		await type(admin.getByLabel(/^Anledning/), 'Arrangerar en egen tävling');
		await pause(admin, 400);
		await tap(admin, admin.getByRole('button', { name: 'Lägg till organisationen' }), 700);
		await expect(admin.getByRole('heading', { level: 1 })).toHaveText(ORGANISATION);
		await expect(admin.getByTestId('representatives')).toContainText('Ingen har loggat in med numret');
		await say(admin, 'Företrädaren behöver inte ha loggat in än. Medlemsnumret räcker.', 500);
		await hush(admin);
		// Ends the recording: the next one is played after it.
		await admin.context().close();

		expect(await sql`select id from app_user where member_no = ${KIM}`).toHaveLength(0);
		const { page: kim } = await actor(browser, 'demo-12-foretradare', DESK5);
		await signIn(kim, 'Kim');
		expect((await sql`select groups from app_user where member_no = ${KIM}`)[0].groups).toEqual([]);
		await kim.waitForLoadState('networkidle').catch(() => undefined);
		await shown(kim);
		await expect(kim.getByText('Hej Kim')).toBeVisible();
		await say(kim, 'Kim är företrädaren, hör inte till någon kår och loggar in för första gången.');
		await tap(kim, kim.getByRole('link', { name: 'Ny tävling' }), 700);
		await kim.waitForLoadState('networkidle').catch(() => undefined);
		await hush(kim);
		await middle(kim.getByLabel('Namn', { exact: true }));
		await type(kim.getByLabel('Namn', { exact: true }), NAME);
		await kim.getByLabel('Datum').fill('2027-09-18');
		const owner = kim.getByLabel('Arrangerande organisation');
		await middle(owner);
		await expect(owner.getByRole('option', { selected: true })).toHaveText(`${ORGANISATION} (utanför Scoutnet)`);
		await owner.focus();
		await say(kim, 'Föreningen finns att välja direkt. Bara de som företräder den ser den här.', 400);
		await tap(kim, kim.getByRole('button', { name: `Skapa ${NAME}` }), 700);
		await kim.waitForURL(`/admin/${AT}`);
		const live = kim.getByRole('button', { name: 'Gör tävlingen live' });
		await middle(live);
		await say(kim, 'Tävlingen är skapad, och Kim är dess ägare.');
		expect(await sql`select 1 from competition_member m join app_user u on u.id = m.user_id where u.member_no = ${KIM} and m.role = 'owner'`).toHaveLength(1);
		await tap(kim, live, 700);
		await expect(live).toHaveCount(0);

		await hush(kim);
		await kim.goto(`/t/${AT}`);
		await expect(kim.getByText(`${ORGANISATION} bjuder in till`)).toBeVisible();
		await say(kim, 'På tävlingens sida står att föreningen arrangerar…');
		await kim.goto(`/personuppgifter?t=${AT}`);
		await expect(kim.getByTestId('privacy')).toContainText(`Personuppgiftsansvarig är ${ORGANISATION}.`);
		await say(kim, '…och den ansvarar för deltagarnas personuppgifter.', 700);

		await hush(kim);
		await kim.goto('/admin');
		const mine = kim.getByTestId('my-organisations').getByRole('link', { name: ORGANISATION });
		await middle(mine);
		await say(kim, 'Under sina tävlingar hittar Kim föreningen…');
		await tap(kim, mine, 700);
		await expect(kim.getByRole('heading', { level: 1 })).toHaveText(ORGANISATION);
		await kim.waitForLoadState('networkidle').catch(() => undefined);
		await expect(kim.getByRole('button', { name: 'Ta bort mig' })).toBeDisabled();
		await say(kim, '…och kan lägga till fler som får skapa tävlingar åt den.');
		await type(kim.getByLabel('Lägg till med medlemsnummer'), ANNA);
		await pause(kim, 300);
		await tap(kim, kim.getByRole('button', { name: 'Lägg till företrädare' }), 500);
		await expect(kim.getByRole('status')).toContainText('Personen är tillagd.');
		await expect(kim.getByTestId(`representative-${ANNA}`)).toContainText('Ingen har loggat in med numret');
		await middle(kim.getByTestId(`representative-${KIM}`));
		await say(kim, 'Anna har aldrig loggat in, men kan läggas till ändå.', 300);
		await say(kim, 'Alla företrädare har samma rätt, och någon som kan logga in måste alltid vara kvar.', 500);
		await hush(kim);
		await kim.context().close();

		const { page: anna } = await actor(browser, 'demo-12-ny', DESK5);
		await signIn(anna, 'Anna');
		await anna.waitForLoadState('networkidle').catch(() => undefined);
		await middle(anna.getByTestId('my-organisations'));
		await shown(anna);
		await say(anna, 'Anna loggar in för första gången, och föreningen finns där direkt.');
		await tap(anna, anna.getByTestId('my-organisations').getByRole('link', { name: ORGANISATION }), 700);
		await expect(anna.getByTestId(`representative-${ANNA}`)).toContainText('Tillagd av Kim Påhittad');
		await expect(anna.getByTestId(`representative-${KIM}`).getByRole('button')).toBeEnabled();
		await say(anna, 'Här syns vilka som företräder föreningen, och vem som lade till dem.', 700);
		await hush(anna);
		await pause(anna, 600);
	} finally {
		await sql`update app_user set name = ${me.name} where id = ${me.id}`;
		await forgetEarlierRecordings();
	}
});

test('13 byta arrangerande organisation', async ({ browser }) => {
	const ORGANISATION = 'Hittepåföreningen';
	const [BENGT, ANNA, KIM] = ['3000001', '3000002', '3000003'];
	const [FIRST, SECOND] = [
		{ name: 'Påhittsträffen 2027', slug: 'pahittstraffen-2027' },
		{ name: 'Påhittshajken 2027', slug: 'pahittshajken-2027' }
	];
	const label = 'Arrangerande organisation';
	const forgetEarlierRecordings = async () => {
		await sql`delete from competition where slug in (${FIRST.slug}, ${SECOND.slug})`;
		await sql`delete from organisation where name = ${ORGANISATION}`;
		await sql`delete from app_user where member_no = ${KIM}`;
		await sql`delete from site_admin where user_id = (select id from app_user where member_no = ${BENGT})`;
	};
	const settled = (p: Page) => p.waitForLoadState('networkidle').catch(() => undefined);
	await forgetEarlierRecordings();
	for (const who of ['Anna', 'Kim']) {
		const p = await browser.newPage({ baseURL: BASE });
		await signIn(p, who);
		await p.close();
	}
	const idOf = async (no: string) => (await sql`select id from app_user where member_no = ${no}`)[0].id as string;
	const [anna, kim, me] = [await idOf(ANNA), await idOf(KIM), (await sql`select id, name from app_user where member_no = ${BENGT}`)[0]];
	const [o] = await sql`insert into organisation (name, org_no) values (${ORGANISATION}, ${inventedOrgNo()}) returning id`;
	await sql`insert into organisation_representative (organisation_id, member_no) values (${o.id}, ${KIM})`;
	for (const c of [FIRST, SECOND]) {
		const [{ id }] = await sql`
			insert into competition (slug, name, start_date, end_date, patrol_code_key, status, owner_group_kind, owner_group_no, owner_group_name, created_by)
			values (${c.slug}, ${c.name}, '2027-09-18', '2027-09-18', 'demo', 'live', 'kar', '900', 'Granlidens scoutkår', ${kim}) returning id`;
		await sql`insert into competition_member (competition_id, user_id, role) values (${id}, ${kim}, 'owner'), (${id}, ${anna}, 'organiser')`;
	}

	try {
		const { page: organiser } = await actor(browser, 'demo-13-arrangor', DESK5);
		await signIn(organiser, 'Anna');
		await organiser.goto(`/admin/${FIRST.slug}/settings`);
		await settled(organiser);
		await shown(organiser);
		const fixed = organiser.getByTestId('owning-organisation');
		await middle(fixed);
		await expect(fixed).toContainText('Granlidens scoutkår');
		await say(organiser, 'Anna är arrangör och ser i inställningarna att fel organisation står som arrangör.');
		await expect(fixed).toContainText('Fråga Kim Påhittad.');
		await expect(organiser.getByRole('combobox', { name: label })).toHaveCount(0);
		await say(organiser, 'Bara ägare kan byta den. Anna ser vem som är ägare: Kim.', 500);
		await hush(organiser);
		await organiser.context().close();

		const { page: owner } = await actor(browser, 'demo-13-agare', DESK5);
		await signIn(owner, 'Kim');
		await owner.goto(`/admin/${FIRST.slug}/settings`);
		await settled(owner);
		await shown(owner);
		const choice = owner.getByRole('combobox', { name: label });
		await middle(choice);
		await expect(choice.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
		await say(owner, 'Kim är ägare och kan välja en annan: föreningen som Kim företräder.');
		await choice.focus();
		await choice.selectOption({ label: `${ORGANISATION} (utanför Scoutnet)` });
		await pause(owner, 900);
		await tap(owner, owner.getByRole('button', { name: 'Spara grundinfo' }), 500);
		await expect(owner.getByRole('status')).toHaveText('Sparat');
		await hush(owner);
		await pause(owner, 600);
		const row = owner.locator('#logg').getByTestId('audit-row').first();
		await middle(row);
		await expect(row).toContainText(`Kim Påhittad · Bytte arrangerande organisation: Granlidens scoutkår → ${ORGANISATION} (utanför Scoutnet)`);
		await say(owner, 'Bytet står i händelseloggen, med organisationen före och efter.', 400);
		await hush(owner);
		await owner.goto(`/personuppgifter?t=${FIRST.slug}`);
		await expect(owner.getByTestId('privacy')).toContainText(`Personuppgiftsansvarig är ${ORGANISATION}.`);
		await say(owner, 'Nu är det föreningen som ansvarar för deltagarnas personuppgifter.', 500);
		await hush(owner);
		await owner.context().close();

		const { page: admin } = await actor(browser, 'demo-13-admin', DESK5);
		await signIn(admin, 'Bengt');
		await sql`update app_user set name = 'Robin Testsson' where id = ${me.id}`;
		await sql`insert into site_admin (user_id, granted_by, reason) values (${me.id}, 'cli:demo', 'Inspelad demo')`;
		await admin.goto(`/site-admin/c/${SECOND.slug}`);
		await settled(admin);
		await shown(admin);
		const section = admin.getByTestId('owning-organisation');
		await middle(section);
		await say(admin, 'Kan ägaren inte göra det själv? Då kan en plattformsadmin byta åt ägaren.');
		const list = section.getByRole('combobox', { name: 'Organisation' });
		await expect(list.getByRole('option')).toHaveText([/^Granlidens scoutkår$/, `${ORGANISATION} (utanför Scoutnet)`]);
		await list.focus();
		await say(admin, 'Här finns bara det som någon av ägarna själv kan välja.');
		await list.selectOption({ label: `${ORGANISATION} (utanför Scoutnet)` });
		await pause(admin, 600);
		await section.getByLabel(/^Anledning/).pressSequentially('Kim bad om hjälp med att byta', { delay: 55 });
		await tap(admin, section.getByRole('button', { name: 'Byt organisation' }), 700);
		await expect(section.getByRole('status')).toHaveText('Den arrangerande organisationen är bytt.');
		await hush(admin);
		const logged = admin.getByTestId('audit-row').first();
		await middle(logged);
		await expect(logged).toContainText(`Robin Testsson · Bytte arrangerande organisation: Granlidens scoutkår → ${ORGANISATION}`);
		await expect(logged).toContainText('Anledning: Kim bad om hjälp med att byta');
		const ownersView = await browser.newPage({ baseURL: BASE });
		await signIn(ownersView, 'Kim');
		await ownersView.goto(`/admin/${SECOND.slug}/settings`);
		await expect(ownersView.locator('#logg').getByTestId('audit-row').first()).toContainText('Anledning: Kim bad om hjälp med att byta');
		await ownersView.close();
		await say(admin, 'Ägarna ser bytet och anledningen i sin händelselogg.', 700);
		await hush(admin);
		await pause(admin, 600);
	} finally {
		await sql`update app_user set name = ${me.name} where id = ${me.id}`;
		await forgetEarlierRecordings();
	}
});

test('14 byta namn och stoppa', async ({ browser }) => {
	const [OLD, NEW, KAR] = ['Hittepåföreningen', 'Hittepåförbundet', 'Granlidens scoutkår'];
	const [BENGT, KIM] = ['3000001', '3000003'];
	const ENDED = { name: 'Påhittsträffen 2026', slug: 'pahittstraffen-2026', year: 2026, status: 'closed' };
	const LIVE = { name: 'Påhittsträffen 2027', slug: 'pahittstraffen-2027', year: 2027, status: 'live' };
	const SERIES = 'pahittstraffen';
	const NEXT = `${SERIES}-2028`;
	const forgetEarlierRecordings = async () => {
		await sql`delete from competition where slug in (${ENDED.slug}, ${LIVE.slug}, ${NEXT})`;
		await sql`delete from series where slug = ${SERIES}`;
		await sql`delete from organisation where name in (${OLD}, ${NEW})`;
		await sql`delete from app_user where member_no = ${KIM}`;
		await sql`delete from site_admin where user_id = (select id from app_user where member_no = ${BENGT})`;
	};
	const settled = (p: Page) => p.waitForLoadState('networkidle').catch(() => undefined);
	await forgetEarlierRecordings();
	const first = await browser.newPage({ baseURL: BASE });
	await signIn(first, 'Kim');
	await first.close();
	const [kim] = await sql`select id from app_user where member_no = ${KIM}`;
	const [me] = await sql`select id, name from app_user where member_no = ${BENGT}`;
	const [o] = await sql`insert into organisation (name, org_no) values (${OLD}, ${inventedOrgNo()}) returning id`;
	await sql`insert into organisation_representative (organisation_id, member_no, added_by) values (${o.id}, ${KIM}, ${me.id})`;
	const [series] = await sql`
		insert into series (slug, name, owner_group_kind, owner_group_no, owner_group_name, created_by)
		values (${SERIES}, 'Påhittsträffen', 'organisation', ${o.id}, ${OLD}, ${kim.id}) returning id`;
	for (const c of [ENDED, LIVE]) {
		const date = `${c.year}-09-18`;
		const [{ id }] = await sql`
			insert into competition
				(slug, name, start_date, end_date, patrol_code_key, status, owner_group_kind, owner_group_no, owner_group_name, created_by, series_id, edition_year)
			values (${c.slug}, ${c.name}, ${date}, ${date}, 'demo', ${c.status}, 'organisation', ${o.id}, ${OLD}, ${kim.id}, ${series.id}, ${c.year}) returning id`;
		await sql`insert into competition_member (competition_id, user_id, role) values (${id}, ${kim.id}, 'owner')`;
	}

	try {
		const { page: admin } = await actor(browser, 'demo-14-admin', DESK5);
		await signIn(admin, 'Bengt');
		await sql`update app_user set name = 'Robin Testsson' where id = ${me.id}`;
		await sql`insert into site_admin (user_id, granted_by, reason) values (${me.id}, 'cli:demo', 'Inspelad demo')`;
		const organisationPage = `/site-admin/o/${o.id}`;
		const reason = (text: string) =>
			admin
				.getByRole('form')
				.getByLabel(/^Anledning/)
				.pressSequentially(text, { delay: 55 });
		await admin.goto(organisationPage);
		await settled(admin);
		await shown(admin);
		await expect(admin.getByRole('heading', { level: 1 })).toHaveText(OLD);
		await say(admin, 'Föreningen har bytt namn. En plattformsadmin ändrar det.');
		await tap(admin, admin.getByRole('button', { name: 'Byt namn' }), 500);
		const rename = admin.getByRole('form', { name: 'Byt namn' });
		await rename.getByLabel('Nytt namn').fill('');
		await rename.getByLabel('Nytt namn').pressSequentially(NEW, { delay: 55 });
		await middle(rename.getByLabel('Behåller det gamla namnet'));
		await say(admin, 'Tävlingar som är avslutade kan behålla det gamla namnet.');
		await tap(admin, rename.getByLabel('Behåller det gamla namnet'), 400);
		await reason('Nytt namn från årsmötet');
		await tap(admin, rename.getByRole('button', { name: 'Spara det nya namnet' }), 600);
		await expect(admin.getByRole('heading', { level: 1 })).toHaveText(NEW);
		await hush(admin);
		await admin.goto(`/t/${LIVE.slug}`);
		await expect(admin.getByText(`Arrangeras av ${NEW}`).first()).toBeVisible();
		await middle(admin.getByText(`Arrangeras av ${NEW}`).first());
		await say(admin, 'Årets tävling visar det nya namnet direkt…');
		await admin.goto(`/t/${ENDED.slug}`);
		await expect(admin.getByText(`Arrangeras av ${OLD}`).first()).toBeVisible();
		await middle(admin.getByText(`Arrangeras av ${OLD}`).first());
		await say(admin, '…och förra årets har kvar det gamla.');
		await hush(admin);

		await admin.goto(organisationPage);
		await settled(admin);
		await tap(admin, admin.getByRole('button', { name: 'Stoppa', exact: true }), 500);
		const stop = admin.getByRole('form', { name: 'Stoppa organisationen' });
		await expect(stop).toContainText('Den går då inte att välja för nya tävlingar och serier.');
		await say(admin, 'Ska organisationen inte arrangera fler tävlingar kan den stoppas.');
		await reason('Föreningen läggs ner i vinter');
		await tap(admin, stop.getByRole('button', { name: 'Stoppa organisationen' }), 600);
		await expect(admin.getByTestId('stopped')).toContainText('Det den redan äger fungerar som förut.');
		await say(admin, 'Tävlingarna den redan har fungerar som förut, och den går att öppna igen.', 400);
		await hush(admin);
		const rows = admin.getByTestId('audit-row');
		await middle(rows.first());
		await expect(rows.nth(0)).toContainText('Anledning: Föreningen läggs ner i vinter');
		await expect(rows.nth(1)).toContainText('Bytte namn på organisationen: 1 tävling, 1 serie, avslutade behöll det gamla namnet');
		await say(admin, 'Ändringarna och anledningarna står i händelseloggen.', 500);
		await hush(admin);
		await admin.context().close();

		const { page: owner } = await actor(browser, 'demo-14-agare', DESK5);
		await signIn(owner, 'Kim');
		await sql`update app_user set groups = ${sql.json([{ groupNo: '900', name: KAR }])} where id = ${kim.id}`;
		await owner.goto(`/admin/series/${SERIES}`);
		await settled(owner);
		await shown(owner);
		await say(owner, 'Kim är ägare och ska skapa nästa års tävling.');
		await tap(owner, owner.getByTestId('series-next'), 600);
		await settled(owner);
		const ask = owner.getByTestId('ask-owner');
		await middle(ask);
		await expect(ask).toContainText(`Organisationen ${NEW} arrangerar ${LIVE.name}, men är stoppad`);
		await say(owner, 'Organisationen är stoppad, så Kim får välja en annan av sina egna.', 500);
		const choice = ask.getByRole('combobox');
		await expect(choice.getByRole('option')).toHaveText(['Välj organisation', KAR]);
		await choice.focus();
		await choice.selectOption({ label: KAR });
		await pause(owner, 800);
		await hush(owner);
		const create = owner.getByRole('button', { name: 'Skapa Påhittsträffen 2028' });
		await middle(create);
		await tap(owner, create, 600);
		await owner.waitForURL(`/admin/${NEXT}?ny=1`);
		await owner.goto(`/admin/${NEXT}/settings`);
		await settled(owner);
		const saved = owner.getByRole('combobox', { name: 'Arrangerande organisation' });
		await middle(saved);
		await expect(saved.getByRole('option', { selected: true })).toHaveText(KAR);
		await say(owner, 'Nu är det kåren som arrangerar 2028 och ansvarar för personuppgifterna.', 700);
		await hush(owner);
		await pause(owner, 600);
	} finally {
		await sql`update app_user set name = ${me.name} where id = ${me.id}`;
		await forgetEarlierRecordings();
	}
});
