/** What the field suites do on a volunteer's phone, through the screens. */
import { expect, type Page } from '@playwright/test';
import { SLUG } from './field-db.ts';

export async function join(p: Page, secret: string, name: string) {
	await p.goto(`/j/${secret}`);
	await p.getByLabel('Vad heter du?').fill(name);
	await p.getByRole('button', { name: 'Öppna min kontroll' }).click();
}

export async function pickByNumber(p: Page, nr: number) {
	await p.getByRole('link', { name: /Skanna patrull/ }).click();
	await p.getByRole('tab', { name: 'Nummer' }).click();
	for (const d of String(nr)) await p.getByRole('button', { name: d, exact: true }).click();
	await p.getByRole('button', { name: new RegExp(`^${nr}`) }).click();
}

export async function scoreK6(p: Page, nr: number, points: number, style: number) {
	await pickByNumber(p, nr);
	await p.getByRole('button', { name: /Ja, sätt poäng|Ändra poäng|Rapportera ändå/ }).click();
	await p.getByRole('button', { name: String(points), exact: true }).click();
	await p.getByRole('button', { name: `Stil ${style}` }).click();
	await p.getByRole('button', { name: `Spara ${points} + ${style} = ${points + style} p` }).click();
	await expect(p.getByText('Sparat!')).toBeVisible();
}

/** The pack the phone holds: what the server has sent it. */
export const packOf = (p: Page) =>
	p.evaluate(
		(slug) =>
			new Promise<{ cursor: number; conflicts?: unknown[]; lead?: { conflicts: unknown[] }; scores: { by: string }[] }>((resolve) => {
				const req = indexedDB.open('st-field');
				req.onsuccess = () => {
					const get = req.result.transaction('packs').objectStore('packs').get(slug);
					get.onsuccess = () => resolve(get.result.pack);
				};
			}),
		SLUG
	);
