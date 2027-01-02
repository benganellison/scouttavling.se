/**
 * Owners manage owners, and the site admin (platform operator):
 * 1. an owner adds a co-owner and transfers ownership; the last owner cannot leave;
 * 2. the CLI makes Bengt site admin, who replaces the owner of a competition whose owner is gone,
 *    suspends and reopens it (the public page says so), takes temporary access (the owner sees
 *    the notice) and reads the audit log;
 * 3. the site admin adds an organisation outside Scoutnet; its representative, without a kår, logs in for the
 *    first time and creates a competition and a series for it, and the public pages and the privacy notice name it;
 * 4. that representative adds another, who finds the organisation and removes the first; the site admin sees what it
 *    owns, and that nobody can act for it when the only one left is suspended;
 * 5. only owners change the owning organisation in the settings, an organiser sees it and whom to ask, and the site admin
 *    changes it for the owners with a reason; the owners' log shows both changes;
 * 6. the site admin renames the organisation, with a closed competition that keeps the old name, and corrects its number;
 * 7. the site admin stops the organisation and opens it again: a form that was open is refused, next year's competition asks
 *    for another owning organisation, and what it owns works as before;
 * 8. a non-admin (and a logged-out visitor) gets 404 on /site-admin.
 * Runs on throwaway competitions next to the demo data and cleans up (audit rows stay: append-only).
 * Run: (in apps/web) PORT=5205 scripts/dev-server.sh start && npx playwright test -c e2e/site-admin.config.ts
 */
import { test, expect, type Page, type Browser } from '@playwright/test';
import { login as devLogin } from './support.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sql } from './field-db.ts';
import { inventedOrgNo } from '../src/lib/server/testing/inventedOrgNo.ts';

test.describe.configure({ mode: 'serial' });

const run = promisify(execFile);
const PHONE = { width: 390, height: 844 };
const shot = (p: Page, n: string) => p.screenshot({ path: `e2e/screenshots/site-admin-${n}.png`, fullPage: true });
const shots = async (p: Page, name: string) => {
	await shot(p, `${name}-desktop`);
	await p.setViewportSize(PHONE);
	expect(await p.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(p, `${name}-phone`);
	await p.setViewportSize({ width: 1280, height: 900 });
};
const OWNERS = 'e2e-agare';
const GONE = 'e2e-borta';
const GONE_NO = '7200001';
const ERIK = '3000001';
const ANNA = '3000002';
/** Without a kår, and never logged in before test 3. */
const KIM = '3000003';
const NEVER_LOGGED_IN = '7200002';
const OUTSIDE = 'e2e-utanfor';
const OUTSIDE_SERIES = 'e2e-utanforserien';
const ORGANISATION = 'Hittepåföreningen';
const RENAMED = 'Hittepåförbundet';
const ENDED = 'e2e-utanfor-avslutad';
const NEXT_YEAR = 'e2e-utanfor-2028';

async function login(browser: Browser, who: 'Bengt' | 'Anna' | 'Kim', viewport = { width: 1280, height: 900 }) {
	const ctx = await browser.newContext({ viewport });
	const page = await ctx.newPage();
	await devLogin(page, who);
	return page;
}

/** goto + wait for hydration (forms use client state). */
async function open(p: Page, path: string) {
	const r = await p.goto(path);
	await p.waitForLoadState('networkidle');
	return r;
}

const cli = (...args: string[]) =>
	run('npm', ['run', '-s', `site-admin:${args[0]}`, '--', ...args.slice(1)], { env: { ...process.env, SITE_ADMIN_OPERATOR: 'e2e' } });

async function competition(slug: string, name: string, ownerNo: string) {
	const [owner] = await sql`select id from app_user where member_no = ${ownerNo}`;
	const [c] = await sql`
		insert into competition (slug, name, start_date, end_date, patrol_code_key, status, owner_group_kind, owner_group_no, owner_group_name, info_text)
		values (${slug}, ${name}, '2027-09-18', '2027-09-18', 'e2e', 'live', 'kar', '900', 'Granlidens scoutkår', 'Påhittad tävling för test.') returning id`;
	await sql`insert into competition_member (competition_id, user_id, role) values (${c.id}, ${owner.id}, 'owner')`;
}

async function cleanup() {
	await sql`delete from competition where slug in (${OWNERS}, ${GONE}, ${OUTSIDE}, ${ENDED}, ${NEXT_YEAR})`;
	await sql`delete from series where slug = ${OUTSIDE_SERIES}`;
	await sql`delete from organisation where name in (${ORGANISATION}, ${RENAMED})`;
	await sql`delete from app_user where member_no in (${GONE_NO}, ${KIM})`;
	await sql`delete from site_admin where user_id = (select id from app_user where member_no = ${ERIK})`;
}

test.beforeAll(async ({ browser }) => {
	await cleanup();
	// Anna must have logged in once to be invited.
	await (await login(browser, 'Anna')).context().close();
	await sql`insert into app_user (member_no, name, groups) values (${GONE_NO}, 'Gustav Slutat', '[]')`;
	await competition(OWNERS, 'Ägartestet 2027', ERIK);
	await competition(GONE, 'Bortaträffen 2027', GONE_NO);
});
test.afterAll(async () => {
	await cleanup();
	await sql.end();
});

test('1. an owner adds a co-owner and transfers ownership; the last owner cannot leave', async ({ browser }) => {
	const bengt = await login(browser, 'Bengt');
	await open(bengt, `/admin/${OWNERS}/settings`);
	const sec = bengt.locator('#agare');
	await expect(sec.getByRole('heading', { name: 'Ägare och arrangörer' })).toBeVisible();
	// Bengt is the only owner and cannot leave or become organiser.
	await expect(sec.getByTestId(`member-${ERIK}`).getByRole('button', { name: 'Lämna' })).toBeDisabled();
	await expect(sec.getByTestId('only-owner')).toHaveText(/Du är enda ägaren/);

	await sec.getByLabel('Bjud in med medlemsnummer').fill(ANNA);
	await sec.getByLabel('Roll').selectOption('owner');
	await sec.getByRole('button', { name: 'Lägg till ägare' }).click();
	await expect(sec.getByRole('status')).toHaveText('Anna Berg är nu ägare.');
	await expect(sec.getByTestId(`member-${ANNA}`)).toContainText('Ägare');
	await expect(sec.getByTestId(`member-${ERIK}`).getByRole('button', { name: 'Lämna' })).toBeEnabled();

	// Make Anna organiser, then hand her the ownership (with a confirmation step).
	await sec.getByTestId(`member-${ANNA}`).getByRole('button', { name: 'Gör till arrangör' }).click();
	await expect(sec.getByTestId(`member-${ANNA}`)).toContainText('Arrangör');
	await sec.getByTestId(`member-${ANNA}`).getByRole('button', { name: 'Överlåt ägarskapet' }).click();
	await expect(sec.getByText(/Överlåt ägarskapet till Anna Berg\?/)).toBeVisible();
	await shot(bengt, 'settings-transfer-confirm');
	await sec.getByRole('button', { name: 'Ja, överlåt' }).click();
	await expect(sec.getByRole('status')).toHaveText(/Anna Berg är nu ägare, och du är arrangör/);
	await expect(sec.getByTestId(`member-${ERIK}`)).toContainText('Arrangör');
	// As organiser Bengt can no longer touch the owner.
	await expect(sec.getByTestId(`member-${ANNA}`).getByRole('button')).toHaveCount(0);
	// The owners' audit log is not shown to organisers.
	await expect(bengt.locator('#logg')).toHaveCount(0);
	await bengt.context().close();

	for (const [name, viewport] of [
		['desktop', { width: 1280, height: 900 }],
		['phone', PHONE]
	] as const) {
		const anna = await login(browser, 'Anna', viewport);
		await open(anna, `/admin/${OWNERS}/settings`);
		const s = anna.locator('#agare');
		await expect(s.getByTestId(`member-${ANNA}`).getByRole('button', { name: 'Lämna' })).toBeDisabled();
		await expect(s.getByTestId('only-owner')).toHaveText(/Du är enda ägaren/);
		// The server enforces it too: a forged leave is refused.
		const forged = await anna.evaluate(async () => {
			const r = await fetch('?/memberLeave', { method: 'POST', body: new FormData(), headers: { 'x-sveltekit-action': 'true' } });
			return r.text();
		});
		expect(forged).toMatch(/minst en ägare/);
		await expect(anna.locator('#logg').getByTestId('audit-row')).toHaveCount(3);
		await expect(anna.locator('#logg')).toContainText('Överlät ägarskapet: Anna Berg');
		await s.scrollIntoViewIfNeeded();
		if (name === 'phone') expect(await anna.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
		await shot(anna, `settings-owners-${name}`);
		await anna.context().close();
	}
});

test('2. the CLI makes Bengt site admin, who replaces a gone owner, suspends, takes temporary access, reads the log', async ({ browser }) => {
	await expect(cli('grant', ERIK)).rejects.toMatchObject({ code: 2 });
	const g = await cli('grant', ERIK, '--reason', 'Driftansvarig under e2e-test');
	expect(g.stdout).toMatch(/Bengt Ellison \(3000001\) is now a site admin \(cli:e2e\)/);
	expect((await cli('list')).stdout).toContain('Bengt Ellison');

	const bengt = await login(browser, 'Bengt');
	await open(bengt, '/admin');
	await bengt.getByRole('link', { name: 'Plattformsadmin' }).click();
	await bengt.getByLabel(/Tävling, serie, adress/).fill('borta');
	await bengt.getByRole('button', { name: 'Sök' }).click();
	const hit = bengt.getByTestId(`hit-${GONE}`);
	await expect(hit).toContainText('Gustav Slutat');
	await expect(hit).toContainText('Patruller');
	await shot(bengt, 'search-desktop');
	await hit.click();
	await expect(bengt.getByRole('heading', { level: 1, name: 'Bortaträffen 2027' })).toBeVisible();
	// A site admin does not get the admin pages automatically.
	const denied = await bengt.request.get(`/admin/${GONE}`);
	expect(denied.status()).toBe(403);

	// Replace the gone owner in one step (a reason is required).
	await open(bengt, `/site-admin/c/${GONE}`);
	const row = bengt.getByTestId(`member-${GONE_NO}`);
	await expect(row.getByRole('button', { name: 'Ta bort' })).toBeDisabled();
	await row.getByRole('button', { name: 'Ersätt ägare' }).click();
	await row.getByLabel('Ny ägares medlemsnummer').fill(ANNA);
	await row.getByRole('button', { name: 'Ersätt', exact: true }).click();
	await expect(bengt.getByRole('alert').first()).toHaveText(/minst 10 tecken/);
	await bengt.locator('#mp-reason').fill('Ägaren har slutat, ärende från distriktet');
	await row.getByRole('button', { name: 'Ersätt', exact: true }).click();
	await expect(bengt.getByTestId(`member-${ANNA}`)).toContainText('Ägare');
	await expect(bengt.getByTestId(`member-${GONE_NO}`)).toHaveCount(0);

	// Suspend: the public page says so; reopen.
	await bengt.locator('#susp-reason').fill('Utreder en anmälan om missbruk');
	await bengt.getByRole('button', { name: 'Stäng av tävlingen' }).click();
	await expect(bengt.getByTestId('suspended-pill')).toBeVisible();
	const pub = await browser.newPage();
	const resp = await pub.goto(`/t/${GONE}`);
	expect(resp?.status()).toBe(423);
	await expect(pub.getByRole('heading', { level: 1 })).toHaveText('Tävlingen är tillfälligt avstängd');
	await shot(pub, 'public-suspended');
	await pub.setViewportSize(PHONE);
	await shot(pub, 'public-suspended-phone');
	await bengt.locator('#susp-reason').fill('Utrett, inget missbruk hittades');
	await bengt.getByRole('button', { name: 'Öppna tävlingen igen' }).click();
	await expect(bengt.getByTestId('suspended-pill')).toHaveCount(0);
	expect((await pub.goto(`/t/${GONE}`))?.status()).toBe(200);
	await pub.close();

	// Temporary access, organiser level, 2 h.
	await bengt.locator('#acc-reason').fill('Ägaren bad om hjälp med kontrollerna');
	await bengt.getByRole('button', { name: 'Ta tillfällig åtkomst' }).click();
	await expect(bengt.getByTestId('access-section')).toContainText('Du har åtkomst till');
	await shot(bengt, 'competition-desktop');
	await bengt.setViewportSize(PHONE);
	await shot(bengt, 'competition-phone');
	await bengt.setViewportSize({ width: 1280, height: 900 });
	await bengt.getByRole('link', { name: 'Öppna tävlingen' }).click();
	await expect(bengt.getByTestId('access-banner')).toContainText('Ägaren bad om hjälp med kontrollerna');

	// The (new) owner sees who had access and why.
	for (const [name, viewport] of [
		['desktop', { width: 1280, height: 900 }],
		['phone', PHONE]
	] as const) {
		const anna = await login(browser, 'Anna', viewport);
		await open(anna, `/admin/${GONE}`);
		await expect(anna.getByTestId('access-notice')).toContainText('Plattformsadmin Bengt Ellison har åtkomst till tävlingen');
		await expect(anna.getByTestId('access-notice')).toContainText('Ägaren bad om hjälp med kontrollerna');
		await shot(anna, `access-notice-${name}`);
		await anna.context().close();
	}

	// The audit log, filtered on the competition.
	await open(bengt, `/site-admin/audit?slug=${GONE}`);
	const rows = bengt.getByTestId('audit-row');
	await expect(rows).toHaveCount(4);
	await expect(rows.nth(0)).toContainText('Tog tillfällig åtkomst');
	await expect(rows.nth(1)).toContainText('Öppnade tävlingen igen');
	await expect(rows.nth(2)).toContainText('Stängde av tävlingen');
	await expect(rows.nth(3)).toContainText('Ersatte ägaren: Gustav Slutat → Anna Berg');
	await expect(rows.nth(3)).toContainText('Anledning: Ägaren har slutat, ärende från distriktet');
	await shot(bengt, 'audit-desktop');
	await bengt.setViewportSize(PHONE);
	expect(await bengt.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(bengt, 'audit-phone');
	await open(bengt, '/site-admin?q=borta');
	await shot(bengt, 'search-phone');
	await bengt.context().close();
});

test('3. an organisation outside Scoutnet is added, and its representative creates a competition for it', async ({ browser }) => {
	const bengt = await login(browser, 'Bengt');
	await open(bengt, '/site-admin/o');
	await bengt.getByLabel('Organisationens namn').fill(ORGANISATION);
	await bengt.getByLabel('Organisationsnummer').fill(inventedOrgNo());
	await bengt.getByLabel('Första företrädarens medlemsnummer').fill(KIM);
	await bengt.getByLabel(/^Anledning/).fill('Arrangerar en egen tävling');
	await bengt.getByRole('button', { name: 'Lägg till organisationen' }).click();
	await expect(bengt.getByRole('heading', { level: 1 })).toHaveText(ORGANISATION);
	await expect(bengt.getByTestId('representatives')).toContainText('Ingen har loggat in med numret');

	// The first login of somebody without a kår.
	expect(await sql`select id from app_user where member_no = ${KIM}`).toHaveLength(0);
	const kim = await login(browser, 'Kim');
	await open(kim, '/admin/new');
	const owner = kim.getByLabel('Arrangerande organisation');
	await expect(owner.getByRole('option')).toHaveText([`${ORGANISATION} (utanför Scoutnet)`]);
	await kim.getByLabel('Namn', { exact: true }).fill('E2E Utanför');
	await kim.getByLabel('Datum').fill('2027-09-18');
	await kim.getByRole('radio', { name: /Ny tävlingsserie/ }).check();
	await kim.getByLabel('Seriens namn').fill('E2E Utanförserien');
	await shot(kim, 'representative-new-desktop');
	await kim.setViewportSize(PHONE);
	expect(await kim.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(kim, 'representative-new-phone');
	await kim.getByRole('button', { name: /^Skapa E2E Utanför/ }).click();
	await kim.waitForURL(`/admin/${OUTSIDE}`);
	await open(kim, `/admin/${OUTSIDE}/settings`);
	await expect(kim.getByLabel('Arrangerande organisation').getByRole('option', { selected: true })).toHaveText(`${ORGANISATION} (utanför Scoutnet)`);
	await shot(kim, 'representative-settings-phone');
	await kim.setViewportSize({ width: 1280, height: 900 });
	await shot(kim, 'representative-settings-desktop');
	await open(kim, `/admin/${OUTSIDE}`);
	await kim.getByRole('button', { name: 'Gör tävlingen live' }).click();
	await expect(kim.getByRole('button', { name: 'Gör tävlingen live' })).toHaveCount(0);

	// What everybody sees.
	const anyone = await browser.newPage();
	await anyone.goto(`/t/${OUTSIDE}`);
	await expect(anyone.getByText(`${ORGANISATION} bjuder in till`)).toBeVisible();
	await shot(anyone, 'outside-public');
	await anyone.goto(`/personuppgifter?t=${OUTSIDE}`);
	await expect(anyone.getByTestId('privacy')).toContainText(`Personuppgiftsansvarig är ${ORGANISATION}.`);
	await shot(anyone, 'outside-privacy');
	await anyone.goto(`/t/${OUTSIDE_SERIES}`);
	await expect(anyone.getByRole('heading', { level: 1 })).toHaveText('E2E Utanförserien');
	await expect(anyone.getByText(`${ORGANISATION} arrangerar`)).toBeVisible();
	await shot(anyone, 'outside-series');
	// The notice without a competition names no organisation, and says that numbers are kept before a login.
	await anyone.goto('/personuppgifter');
	await expect(anyone.getByTestId('privacy')).toContainText('Personuppgiftsansvarig är organisationen som arrangerar tävlingen.');
	await expect(anyone.getByTestId('privacy-representatives')).toContainText('Numret sparas även innan personen har loggat in.');
	await anyone.close();

	// Representing it is no role in anybody else's competitions, and the site admin now sees who it is.
	expect((await kim.request.get(`/admin/${GONE}`)).status()).toBe(403);
	await bengt.reload();
	await expect(bengt.getByTestId('representatives')).toContainText('Kim Påhittad');
	await bengt.context().close();
	await kim.context().close();
});

test('4. representatives add and remove each other, and the site admin sees whether anybody can act for it', async ({ browser }) => {
	const kim = await login(browser, 'Kim');
	await open(kim, '/admin');
	await shots(kim, 'my-organisations');
	await kim.getByTestId('my-organisations').getByRole('link', { name: ORGANISATION }).click();
	await expect(kim.getByRole('heading', { level: 1 })).toHaveText(ORGANISATION);
	const address = new URL(kim.url()).pathname;
	await kim.waitForLoadState('networkidle');
	const person = (p: Page, no: string) => p.getByTestId(`representative-${no}`);
	const add = async (no: string) => {
		await kim.getByLabel('Lägg till med medlemsnummer').fill(no);
		await kim.getByRole('button', { name: 'Lägg till företrädare' }).click();
	};
	await expect(person(kim, KIM).getByRole('button', { name: 'Ta bort mig' })).toBeDisabled();
	await expect(person(kim, KIM)).toContainText('Du är den enda som kan logga in');

	await add(NEVER_LOGGED_IN);
	await expect(person(kim, NEVER_LOGGED_IN)).toContainText('Ingen har loggat in med numret');
	await expect(person(kim, KIM).getByRole('button', { name: 'Ta bort mig' })).toBeDisabled();
	await add(NEVER_LOGGED_IN);
	await expect(kim.getByRole('alert')).toHaveText('Någon med det numret företräder redan organisationen.');
	await person(kim, NEVER_LOGGED_IN)
		.getByRole('button', { name: /^Ta bort/ })
		.click();
	await shots(kim, 'representatives');
	await kim.getByRole('button', { name: 'Ja, ta bort' }).click();
	await expect(person(kim, NEVER_LOGGED_IN)).toHaveCount(0);

	await add(ANNA);
	await expect(kim.getByRole('status')).toHaveText('Anna Berg företräder nu organisationen.');
	await expect(person(kim, ANNA)).toContainText('Tillagd av Kim Påhittad');
	await expect(person(kim, KIM).getByRole('button', { name: 'Ta bort mig' })).toBeEnabled();

	const anna = await login(browser, 'Anna');
	await open(anna, '/admin/new');
	await expect(anna.getByLabel('Arrangerande organisation').getByRole('option', { name: ORGANISATION })).toHaveCount(1);
	await open(anna, '/admin');
	await anna.getByTestId('my-organisations').getByRole('link', { name: ORGANISATION }).click();
	await expect(anna).toHaveURL(address);
	await anna.waitForLoadState('networkidle');
	await person(anna, KIM)
		.getByRole('button', { name: /^Ta bort/ })
		.click();
	await anna.getByRole('button', { name: 'Ja, ta bort' }).click();
	await expect(anna.getByRole('status')).toHaveText('Kim Påhittad företräder inte längre organisationen.');

	expect((await open(kim, address))?.status()).toBe(404);
	await open(kim, '/admin/new');
	await expect(kim.getByTestId('no-owner')).toContainText('Ditt konto är inte kopplat till någon kår i Scoutnet');
	await shot(kim, 'no-owner-desktop');
	await kim.setViewportSize(PHONE);
	expect(await kim.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(kim, 'no-owner-phone');
	await open(kim, '/admin');
	await expect(kim.getByTestId('my-organisations')).toHaveCount(0);
	await expect(kim.getByRole('link', { name: /E2E Utanför/ }).first()).toBeVisible();
	await kim.context().close();

	const bengt = await login(browser, 'Bengt');
	await open(bengt, '/site-admin/o');
	await expect(bengt.getByTestId('organisations')).not.toContainText('Ingen kan företräda den');
	await bengt.getByRole('link', { name: ORGANISATION }).click();
	await expect(bengt.getByRole('heading', { level: 1 })).toHaveText(ORGANISATION);
	await bengt.waitForLoadState('networkidle');
	await expect(bengt.getByTestId('nobody')).toHaveCount(0);
	const owned = bengt.getByTestId('owned').getByRole('link');
	await expect(owned).toHaveText(['E2E Utanförserien', /^E2E Utanför/]);
	await expect(owned.nth(0)).toHaveAttribute('href', `/site-admin/s/${OUTSIDE_SERIES}`);
	await expect(owned.nth(1)).toHaveAttribute('href', `/site-admin/c/${OUTSIDE}`);
	const rows = bengt.getByTestId('audit-row');
	await expect(rows).toHaveCount(5);
	await expect(rows.nth(0)).toContainText('Anna Berg · Tog bort en företrädare: Kim Påhittad');
	await expect(rows.nth(2)).toContainText('Kim Påhittad · Tog bort en företrädare: någon som aldrig hade loggat in');
	await expect(bengt.getByRole('list', { name: 'Händelselogg' })).not.toContainText(/\d{7}/);

	await expect(person(bengt, ANNA).getByRole('button', { name: /^Ta bort/ })).toBeDisabled();
	await bengt.getByLabel('Lägg till med medlemsnummer').fill(NEVER_LOGGED_IN);
	await bengt.getByRole('button', { name: 'Lägg till företrädare' }).click();
	await expect(bengt.getByRole('alert')).toHaveText(/minst 10 tecken/);
	await bengt.getByLabel(/^Anledning/).fill('Föreningen mejlade och bad om det');
	await bengt.getByRole('button', { name: 'Lägg till företrädare' }).click();
	await expect(person(bengt, NEVER_LOGGED_IN)).toContainText('Tillagd av Bengt Ellison');
	await sql`update app_user set suspended_at = now() where member_no = ${ANNA}`;
	try {
		await open(bengt, new URL(bengt.url()).pathname);
		await expect(bengt.getByTestId('nobody')).toContainText('Alla företrädare som har loggat in är avstängda.');
		await expect(person(bengt, ANNA)).toContainText('Avstängd');
		await shots(bengt, 'organisation');
		await open(bengt, '/site-admin/o');
		await expect(bengt.getByTestId('organisations')).toContainText('Ingen kan företräda den');
		await shots(bengt, 'organisations');
	} finally {
		await sql`update app_user set suspended_at = null where member_no = ${ANNA}`;
	}
	await bengt.context().close();
});

test('5. only owners change the owning organisation, and the site admin does it for them', async ({ browser }) => {
	const label = 'Arrangerande organisation';
	const bengt = await login(browser, 'Bengt');
	await open(bengt, `/admin/${OWNERS}/settings`);
	const fixed = bengt.getByTestId('owning-organisation');
	await expect(fixed).toContainText('Granlidens scoutkår');
	await expect(fixed).toContainText('Fråga Anna Berg.');
	await expect(bengt.getByRole('combobox', { name: label })).toHaveCount(0);
	await bengt.getByLabel('Plats').fill('Påhittsskogen');
	await bengt.getByRole('button', { name: 'Spara grundinfo' }).click();
	await expect(bengt.getByRole('status')).toHaveText('Sparat');
	await shot(bengt, 'owning-organiser-desktop');
	await bengt.setViewportSize(PHONE);
	expect(await bengt.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(bengt, 'owning-organiser-phone');
	await bengt.setViewportSize({ width: 1280, height: 900 });

	const anna = await login(browser, 'Anna');
	await open(anna, `/admin/${OWNERS}/settings`);
	const choice = anna.getByRole('combobox', { name: label });
	await expect(choice.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
	await choice.selectOption({ label: 'Gökskogens scoutdistrikt' });
	await anna.getByRole('button', { name: 'Spara grundinfo' }).click();
	await expect(anna.getByRole('status')).toHaveText('Sparat');
	await expect(anna.locator('#logg').getByTestId('audit-row').first()).toContainText(
		'Anna Berg · Bytte arrangerande organisation: Granlidens scoutkår → Gökskogens scoutdistrikt'
	);

	await open(bengt, `/site-admin/c/${OWNERS}`);
	const section = bengt.locator('section').filter({ has: bengt.getByRole('heading', { name: label }) });
	await expect(section.getByRole('option', { selected: true })).toHaveText('Gökskogens scoutdistrikt');
	await section.getByLabel('Organisation', { exact: true }).selectOption({ label: 'Granlidens scoutkår' });
	await section.getByRole('button', { name: 'Byt organisation' }).click();
	await expect(section.getByRole('alert')).toHaveText(/minst 10 tecken/);
	await section.getByLabel(/^Anledning/).fill(`Medlem ${ANNA} bad om hjälp`);
	await section.getByRole('button', { name: 'Byt organisation' }).click();
	await expect(section.getByRole('alert')).toHaveText(/Anledningen innehåller ett medlemsnummer/);
	await expect(section.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
	await shot(bengt, 'owning-site-admin-refused-desktop');
	await bengt.setViewportSize(PHONE);
	await shot(bengt, 'owning-site-admin-refused-phone');
	await bengt.setViewportSize({ width: 1280, height: 900 });
	await section.getByLabel(/^Anledning/).fill('Ägaren bad om hjälp med att byta');
	await section.getByRole('button', { name: 'Byt organisation' }).click();
	await expect(section.getByRole('status')).toHaveText('Den arrangerande organisationen är bytt.');
	await expect(section.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
	await shot(bengt, 'owning-site-admin-desktop');
	await bengt.setViewportSize(PHONE);
	expect(await bengt.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(bengt, 'owning-site-admin-phone');

	await open(anna, `/admin/${OWNERS}/settings`);
	await expect(choice.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
	const row = anna.locator('#logg').getByTestId('audit-row').first();
	await expect(row).toContainText('Bytte arrangerande organisation: Gökskogens scoutdistrikt → Granlidens scoutkår');
	await expect(row).toContainText('Anledning: Ägaren bad om hjälp med att byta');

	const changedByAnotherOwner = { no: '901', name: 'Påhittsby scoutkår' };
	await sql`update competition set owner_group_no = ${changedByAnotherOwner.no}, owner_group_name = ${changedByAnotherOwner.name} where slug = ${OWNERS}`;
	await anna.getByLabel('Plats').fill('Hittepåängen');
	await anna.getByRole('button', { name: 'Spara grundinfo' }).click();
	await expect(anna.getByRole('status')).toHaveText('Sparat');
	expect(await sql`select owner_group_no as no, owner_group_name as name, location from competition where slug = ${OWNERS}`).toMatchObject([
		{ ...changedByAnotherOwner, location: 'Hittepåängen' }
	]);
	await expect(choice.getByRole('option', { selected: true })).toHaveText(changedByAnotherOwner.name);
	await shot(anna, 'owning-owner-desktop');
	await anna.setViewportSize(PHONE);
	expect(await anna.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(anna, 'owning-owner-phone');
	await anna.context().close();
	await open(bengt, `/site-admin/audit?slug=${OWNERS}`);
	await shot(bengt, 'owning-audit-phone');
	await bengt.context().close();
});

test('6. the site admin renames an organisation and corrects its number', async ({ browser }) => {
	await competition(ENDED, 'E2E Avslutad 2026', KIM);
	await sql`
		update competition set status = 'closed', owner_group_kind = 'organisation', owner_group_name = ${ORGANISATION},
			owner_group_no = (select id::text from organisation where name = ${ORGANISATION})
		where slug = ${ENDED}`;
	await sql`update competition set status = 'live' where slug = ${OUTSIDE}`;
	const bengt = await login(browser, 'Bengt');
	await open(bengt, '/site-admin/o');
	await bengt.getByRole('link', { name: ORGANISATION }).click();
	await bengt.waitForLoadState('networkidle');

	await bengt.getByRole('button', { name: 'Byt namn' }).click();
	const rename = bengt.getByRole('form', { name: 'Byt namn' });
	await rename.getByLabel('Nytt namn').fill(RENAMED);
	await rename.getByRole('button', { name: 'Spara det nya namnet' }).click();
	await expect(rename).toContainText('Välj vilket namn avslutade tävlingar ska ha.');
	await expect(rename).toContainText(/Skriv en anledning/);
	await shots(bengt, 'organisation-rename');
	await expect(rename.getByLabel('Behåller det gamla namnet')).toHaveAccessibleDescription(/om en tävling öppnas igen senare/);
	await rename.getByLabel('Behåller det gamla namnet').check();
	await rename.getByLabel(/^Anledning/).fill('Föreningen bytte namn på årsmötet');
	await rename.getByRole('button', { name: 'Spara det nya namnet' }).click();
	await expect(bengt.getByRole('status')).toHaveText(`Organisationen heter nu ${RENAMED}.`);
	await expect(bengt.getByRole('heading', { level: 1 })).toHaveText(RENAMED);

	const orgNo = inventedOrgNo();
	const shown = `${orgNo.slice(0, 6)}-${orgNo.slice(6)}`;
	await bengt.getByRole('button', { name: 'Rätta organisationsnumret' }).click();
	const number = bengt.getByRole('form', { name: 'Rätta organisationsnumret' });
	await number.getByLabel(/^Anledning/).fill('En siffra blev fel från början');
	await number.getByRole('button', { name: 'Spara det rätta numret' }).click();
	await expect(number).toContainText('Organisationen har redan det numret.');
	await number.getByLabel('Rätt organisationsnummer').fill(shown);
	await shots(bengt, 'organisation-number');
	await number.getByRole('button', { name: 'Spara det rätta numret' }).click();
	await expect(bengt.getByRole('status')).toHaveText('Organisationsnumret är rättat.');
	await expect(bengt.getByText(`Organisationsnummer ${shown}`)).toBeVisible();
	const rows = bengt.getByTestId('audit-row');
	await expect(rows.nth(0)).toContainText('Rättade organisationsnumret');
	await expect(rows.nth(1)).toContainText('Bytte namn på organisationen: 1 tävling, 1 serie, avslutade behöll det gamla namnet');
	await expect(bengt.getByTestId('owned').getByRole('link')).toHaveCount(3);
	await bengt.context().close();

	const anyone = await (await browser.newContext({ viewport: PHONE })).newPage();
	for (const [slug, name] of [
		[OUTSIDE, RENAMED],
		[OUTSIDE_SERIES, RENAMED],
		[ENDED, ORGANISATION]
	]) {
		await open(anyone, `/t/${slug}`);
		await expect(anyone.getByText(`Arrangeras av ${name}`).first()).toBeVisible();
	}
	await open(anyone, `/personuppgifter?t=${OUTSIDE}`);
	await expect(anyone.getByTestId('privacy')).toContainText(RENAMED);
	await anyone.context().close();
});

test('7. a stopped organisation can’t be chosen, and next year’s competition asks for another', async ({ browser }) => {
	await sql`
		insert into competition_member (competition_id, user_id, role)
		select c.id, u.id, 'organiser' from competition c, app_user u where c.slug in (${OUTSIDE}, ${ENDED}) and u.member_no = ${ANNA}`;
	const anna = await login(browser, 'Anna');
	await open(anna, '/admin/new');
	await anna.getByLabel('Namn', { exact: true }).fill('E2E För sent');
	await anna.getByLabel('Datum').fill('2027-09-18');
	const owner = anna.getByLabel('Arrangerande organisation');
	await owner.selectOption({ label: `${RENAMED} (utanför Scoutnet)` });

	const bengt = await login(browser, 'Bengt');
	await open(bengt, '/site-admin/o');
	await bengt.getByRole('link', { name: RENAMED }).click();
	await bengt.waitForLoadState('networkidle');
	await bengt.getByRole('button', { name: 'Stoppa', exact: true }).click();
	const stop = bengt.getByRole('form', { name: 'Stoppa organisationen' });
	await stop.getByRole('button', { name: 'Stoppa organisationen' }).click();
	await expect(stop).toContainText(/Skriv en anledning/);
	await shots(bengt, 'organisation-stop');
	await stop.getByLabel(/^Anledning/).fill('Föreningen har lagts ner');
	await stop.getByRole('button', { name: 'Stoppa organisationen' }).click();
	await expect(bengt.getByRole('status')).toHaveText('Organisationen är stoppad.');
	await expect(bengt.getByTestId('stopped')).toContainText('Organisationen är stoppad sedan');
	await expect(bengt.getByTestId('audit-row').first()).toContainText('Stoppade organisationen');
	await shots(bengt, 'organisation-stopped');
	await open(bengt, '/site-admin/o');
	await expect(bengt.getByTestId('organisations').getByRole('listitem').filter({ hasText: RENAMED })).toContainText('Stoppad');
	await shots(bengt, 'organisations-stopped');

	await anna.getByRole('button', { name: /^Skapa E2E För sent/ }).click();
	await expect(anna.getByText(`Organisationen ${RENAMED} är stoppad och kan inte väljas. Välj en annan arrangerande organisation.`).first()).toBeVisible();
	await expect(anna.getByLabel('Namn', { exact: true })).toHaveValue('E2E För sent');
	await expect(owner.getByRole('option', { selected: true })).toHaveText(`${RENAMED} (utanför Scoutnet)`);
	await shots(anna, 'stopped-new');
	await open(anna, '/admin');
	await expect(anna.getByTestId('my-organisations')).toContainText('Stoppad');
	await shots(anna, 'my-organisations-stopped');
	await anna.getByTestId('my-organisations').getByRole('link', { name: RENAMED }).click();
	await expect(anna.getByTestId('stopped')).toContainText('Organisationen är stoppad.');
	await expect(anna.getByText('De kan skapa tävlingar för den först om den öppnas igen.')).toBeVisible();
	await expect(anna.getByLabel('Lägg till med medlemsnummer')).toBeVisible();
	await shots(anna, 'representatives-stopped');

	const kim = await login(browser, 'Kim');
	await open(kim, `/admin/${OUTSIDE}/settings`);
	await kim.getByLabel('Plats').fill('Påhittsskogen');
	await kim.getByRole('button', { name: 'Spara grundinfo' }).click();
	await expect(kim.getByRole('status')).toHaveText('Sparat');
	await expect(kim.getByLabel('Arrangerande organisation').getByRole('option', { selected: true })).toHaveText(`${RENAMED} (utanför Scoutnet)`);
	await shots(kim, 'stopped-settings');
	await open(kim, `/admin/${OUTSIDE}/next-edition`);
	await expect(kim.getByTestId('ask-owner')).toContainText('Du har ingen annan organisation att välja, så du kan inte skapa');
	await expect(kim.getByRole('button', { name: /^Skapa/ })).toHaveCount(0);
	await shots(kim, 'stopped-next-nothing');
	await kim.context().close();

	await open(anna, `/admin/${ENDED}/next-edition`);
	await expect(anna.getByTestId('ask-owner')).toContainText('Serien E2E Avslutad skapas samtidigt och får samma organisation.');
	await shots(anna, 'stopped-next-one-off');
	await open(anna, `/admin/${OUTSIDE}/next-edition`);
	const ask = anna.getByTestId('ask-owner');
	await expect(ask).toContainText(`Organisationen ${RENAMED} arrangerar E2E Utanför, men är stoppad`);
	await shots(anna, 'stopped-next');
	await anna.getByLabel('Namn', { exact: true }).fill('E2E Utanför 2028');
	await anna.getByLabel('Adress').fill(NEXT_YEAR);
	const create = anna.getByRole('button', { name: /^Skapa/ });
	await create.click();
	await expect(ask).toContainText('Välj en arrangerande organisation i listan.');
	await expect(anna.getByLabel('Namn', { exact: true })).toHaveValue('E2E Utanför 2028');
	await shots(anna, 'stopped-next-refused');
	await ask.getByRole('combobox').selectOption({ label: 'Granlidens scoutkår' });
	await create.click();
	await anna.waitForURL(`/admin/${NEXT_YEAR}?ny=1`);
	await open(anna, `/admin/${NEXT_YEAR}/settings`);
	await expect(anna.getByLabel('Arrangerande organisation').getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');

	const anyone = await browser.newPage();
	await anyone.goto(`/t/${OUTSIDE}`);
	await expect(anyone.getByText(`Arrangeras av ${RENAMED}`).first()).toBeVisible();
	await anyone.close();

	await bengt.getByRole('link', { name: RENAMED }).click();
	await bengt.waitForLoadState('networkidle');
	await bengt.getByRole('button', { name: 'Öppna igen' }).click();
	const reopen = bengt.getByRole('form', { name: 'Öppna organisationen igen' });
	await reopen.getByLabel(/^Anledning/).fill('Föreningen har kommit igång igen');
	await shots(bengt, 'organisation-open-again');
	const openedByAnother = await sql`update organisation set stopped_at = null where name = ${RENAMED} returning id`;
	await reopen.getByRole('button', { name: 'Öppna organisationen' }).click();
	await expect(reopen.getByRole('alert')).toHaveText('Organisationen är redan öppen. Inget sparades. Ladda om sidan, så ser du hur det är nu.');
	await shots(bengt, 'organisation-already-open');
	await sql`update organisation set stopped_at = now() where id = ${openedByAnother[0].id}`;
	await reopen.getByRole('button', { name: 'Öppna organisationen' }).click();
	await expect(bengt.getByRole('status')).toHaveText('Organisationen är öppen igen.');
	await expect(bengt.getByTestId('stopped')).toHaveCount(0);
	await open(anna, '/admin/new');
	await expect(owner.getByRole('option', { name: RENAMED })).toHaveCount(1);
	await anna.context().close();
	await bengt.context().close();
});

test('8. a non-admin and a logged-out visitor get 404 on /site-admin', async ({ browser }) => {
	const anna = await login(browser, 'Anna');
	await expect(anna.getByRole('link', { name: 'Plattformsadmin' })).toHaveCount(0);
	for (const path of ['/site-admin', '/site-admin/audit', '/site-admin/o', `/site-admin/c/${GONE}`]) {
		expect((await open(anna, path))?.status()).toBe(404);
	}
	await expect(anna.getByRole('heading', { level: 1 })).toHaveText('Sidan finns inte');
	const forged = await anna.request.post(`/site-admin/c/${GONE}?/suspend`, {
		form: { suspend: '1', reason: 'Försöker utan behörighet' },
		headers: { origin: new URL(anna.url()).origin }
	});
	expect(forged.status()).toBe(404);
	const [c] = await sql`select suspended_at from competition where slug = ${GONE}`;
	expect(c.suspended_at).toBeNull();
	await anna.context().close();
	const anon = await browser.newPage();
	expect((await anon.goto('/site-admin'))?.status()).toBe(404);
	await anon.close();
	// Revoking removes the area for Bengt too.
	await cli('revoke', ERIK, '--reason', 'Slut på e2e-testet');
	const bengt = await login(browser, 'Bengt');
	expect((await open(bengt, '/site-admin'))?.status()).toBe(404);
	await bengt.context().close();
});
