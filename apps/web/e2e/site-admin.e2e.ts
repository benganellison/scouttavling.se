/**
 * Owners manage owners, and the site admin (platform operator):
 * 1. an owner adds a co-owner and transfers ownership; the last owner cannot leave;
 * 2. the CLI makes Bengt site admin, who replaces the owner of a competition whose owner is gone,
 *    suspends and reopens it (the public page says so), takes temporary access (the owner sees
 *    the notice) and reads the audit log;
 * 3. the site admin adds an organisation outside Scoutnet; its representative, without a kår, logs in for the
 *    first time and creates a competition and a series for it, and the public pages and the privacy notice name it;
 * 4. only owners change the owning organisation in the settings, an organiser sees it and whom to ask, and the site admin
 *    changes it for the owners with a reason; the owners' log shows both changes;
 * 5. a non-admin (and a logged-out visitor) gets 404 on /site-admin.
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
const OWNERS = 'e2e-agare';
const GONE = 'e2e-borta';
const GONE_NO = '7200001';
const ERIK = '3000001';
const ANNA = '3000002';
/** Without a kår, and never logged in before test 3. */
const KIM = '3000003';
const OUTSIDE = 'e2e-utanfor';
const OUTSIDE_SERIES = 'e2e-utanforserien';
const ORGANISATION = 'Hittepåföreningen';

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
	await sql`delete from competition where slug in (${OWNERS}, ${GONE}, ${OUTSIDE})`;
	await sql`delete from series where slug = ${OUTSIDE_SERIES}`;
	await sql`delete from organisation where name = ${ORGANISATION}`;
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

	// No longer a representative: nothing to choose, without a new login, and it says why.
	await sql`delete from organisation_representative where member_no = ${KIM}`;
	await open(kim, '/admin/new');
	await expect(kim.getByTestId('no-owner')).toContainText('Ditt konto är inte kopplat till någon kår i Scoutnet');
	await shot(kim, 'no-owner-desktop');
	await kim.setViewportSize(PHONE);
	expect(await kim.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(kim, 'no-owner-phone');
	await kim.context().close();
});

test('4. only owners change the owning organisation, and the site admin does it for them', async ({ browser }) => {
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
	await expect(section.getByRole('option', { selected: true })).toHaveText('Granlidens scoutkår');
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
	await shot(anna, 'owning-owner-desktop');
	await anna.setViewportSize(PHONE);
	expect(await anna.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
	await shot(anna, 'owning-owner-phone');
	await anna.context().close();
	await open(bengt, `/site-admin/audit?slug=${OWNERS}`);
	await shot(bengt, 'owning-audit-phone');
	await bengt.context().close();
});

test('5. a non-admin and a logged-out visitor get 404 on /site-admin', async ({ browser }) => {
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
