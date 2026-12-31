/**
 * Importing a file with patrols that have been removed (#31): the review step asks about each of them,
 * nothing can be imported until somebody has chosen, and a patrol removed after the review stops the
 * import. All data is invented and removed afterwards.
 *
 * Run (in apps/web): scripts/e2e-dev.sh import-removed
 */
import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { SLUG, compId, sql } from './field-db.ts';

test.describe.configure({ mode: 'serial' });

const mark = Date.now() % 10000;
const [A, B, C] = ['Lekatterna', 'Hermelinerna', 'Grävlingarna'].map((n) => `${n} ${mark}`);
const FILE = [
	'Patrullnamn;Kår;Mobil;Medlemmar',
	`${A};Testkåren;070-100 00 01;"Alva Påhittad\nBo Påhittad"`,
	`${B};Testkåren;070-100 00 02;Cleo Påhittad`,
	`${C};Testkåren;070-100 00 03;Dan Påhittad`
].join('\n');
let admin: BrowserContext;
let hq: Page;

test.beforeAll(async ({ browser }) => {
	admin = await browser.newContext({ viewport: { width: 1280, height: 900 } });
	hq = await admin.newPage();
	await hq.goto('/login');
	await hq.getByRole('button', { name: /Logga in som Bengt/ }).click();
	await hq.waitForURL(/\/admin/);
	await review(FILE);
	await importing(3).click();
	await expect(hq.getByText('3 patruller importerade.')).toBeVisible();
});
test.afterAll(async () => {
	await sql`delete from patrol where competition_id = ${await compId()} and name in ${sql([A, B, C])}`;
	await sql`update competition set max_patrols = 40 where slug = ${SLUG}`;
	await admin?.close();
	await sql.end();
});

async function review(csv: string) {
	await hq.goto(`/admin/${SLUG}/import`);
	await hq.waitForLoadState('networkidle');
	await hq.locator('input[type=file]').setInputFiles({ name: 'patruller.csv', mimeType: 'text/csv', buffer: Buffer.from(csv, 'utf-8') });
	await hq.getByRole('button', { name: 'Granska', exact: true }).click();
}
const importing = (n: number) => hq.getByRole('button', { name: `Importera ${n} patruller` });
const row = (name: string) => hq.getByRole('row').filter({ hasText: name });
const question = (name: string) => hq.getByTestId('import-removed').filter({ hasText: name });
const setRemoved = async (name: string, removed: boolean) =>
	sql`update patrol set removed_at = ${removed ? sql`now()` : null}, removed_via = ${removed ? 'organiser' : null} where competition_id = ${await compId()} and name = ${name}`;
const stored = async () =>
	sql`select name, contact_phone as phone, removed_at is not null as removed from patrol where competition_id = ${await compId()} and name in ${sql([A, B, C])} order by number`;

test('asks about each removed patrol, and imports nothing until all are chosen', async () => {
	await setRemoved(A, true);
	await setRemoved(B, true);
	await review(FILE.replaceAll('070-100', '070-200'));
	await expect(row(A)).toContainText('Borttagen: välj');
	await expect(row(C)).toContainText('Uppdateras');
	await expect(question(A)).toContainText('är borttagen');
	await expect(importing(3)).toBeDisabled();
	await hq.screenshot({ path: 'e2e/screenshots/import-removed-question.png', fullPage: true });

	await hq.getByRole('button', { name: `Återställ ${A}` }).click();
	await expect(row(A)).toContainText('Återställs');
	await expect(importing(3)).toBeDisabled();
	await hq.getByRole('button', { name: `Hoppa över raden: ${B}` }).click();
	await expect(row(B)).toContainText('Hoppas över');
	// A choice can be changed, and is then missing again.
	await hq.getByRole('button', { name: `Ändra valet för ${B}` }).click();
	await expect(importing(3)).toBeDisabled();
	await hq.getByRole('button', { name: `Hoppa över raden: ${B}` }).click();

	const sent = hq.waitForRequest((r) => r.method() === 'POST' && r.url().includes('commit'));
	await importing(2).click();
	const body = (await sent).postData() ?? '';
	expect(body).toContain('Alva');
	expect(body).not.toContain('Cleo'); // nobody in a row that is skipped is sent
	await expect(hq.getByText('2 patruller importerade.')).toBeVisible();
	await expect(hq.getByRole('status')).toContainText('0 nya, 1 uppdaterade, 1 återställda, 3 scouter. 1 rad hoppades över.');
	expect(await stored()).toMatchObject([
		{ name: A, phone: '070-200 00 01', removed: false },
		{ name: B, phone: '070-100 00 02', removed: true },
		{ name: C, phone: '070-200 00 03', removed: false }
	]);
});

test('a patrol that is removed after the review stops the import, and the page asks about it', async () => {
	await setRemoved(B, false);
	const before = await stored();
	await review(FILE.replaceAll('070-100', '070-300'));
	await expect(row(A)).toContainText('Uppdateras');
	await setRemoved(A, true);
	await importing(3).click();
	await expect(hq.getByRole('alert')).toContainText('Ingenting har importerats');
	await expect(question(A)).toBeVisible();
	expect(await stored()).toMatchObject(before.map((p) => ({ ...p, removed: p.name === A })));
	// The file is still there: choose, and go on.
	await hq.getByRole('button', { name: `Återställ ${A}` }).click();
	await importing(3).click();
	await expect(hq.getByText('3 patruller importerade.')).toBeVisible();
	expect((await stored()).map((p) => [p.phone, p.removed])).toEqual([
		['070-300 00 01', false],
		['070-300 00 02', false],
		['070-300 00 03', false]
	]);
});

test('warns when the competition gets too full, and lets the organiser go on', async () => {
	await setRemoved(A, true);
	await setRemoved(B, true);
	await sql`update competition set max_patrols = 1 where slug = ${SLUG}`;
	await review(FILE);
	const warning = hq.getByTestId('import-over-limit');
	await hq.getByRole('button', { name: 'Hoppa över alla 2' }).click();
	await expect(importing(1)).toBeEnabled();
	await expect(warning).toHaveCount(0);
	for (const name of [A, B]) await hq.getByRole('button', { name: `Ändra valet för ${name}` }).click();
	await hq.getByRole('button', { name: 'Återställ alla 2' }).click();
	await expect(warning).toContainText('Tävlingen har plats för 1 patruller');
	await hq.screenshot({ path: 'e2e/screenshots/import-removed-full.png', fullPage: true });
	await importing(3).click();
	await expect(hq.getByText('3 patruller importerade.')).toBeVisible();
	await expect(warning).toContainText('fler patruller');
});

test('says how many members the import removed, and where they can be restored', async () => {
	await sql`update competition set max_patrols = 40 where slug = ${SLUG}`;
	const removed = hq.getByTestId('import-members-removed');
	await review(FILE.replace('\nBo Påhittad', ''));
	await importing(3).click();
	await expect(hq.getByText('3 patruller importerade.')).toBeVisible();
	await expect(removed).toContainText('1 medlem som inte finns i filen är nu borttagen.');
	await hq.screenshot({ path: 'e2e/screenshots/import-removed-members.png', fullPage: true });
	await removed.getByRole('link', { name: 'Borttagna' }).click();
	await expect(hq.getByRole('article', { name: 'Bo Påhittad' })).toContainText('vid import');
	await hq.getByRole('button', { name: 'Återställ Bo Påhittad' }).click();
	await expect(hq.getByTestId('removal-answer')).toContainText(`Bo Påhittad är återställd i patrull`);
	// The same file as at first: nobody is missing in it.
	await review(FILE);
	await importing(3).click();
	await expect(hq.getByText('3 patruller importerade.')).toBeVisible();
	await expect(removed).toHaveCount(0);
});
