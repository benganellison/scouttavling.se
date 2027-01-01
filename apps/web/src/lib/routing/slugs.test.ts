import { describe, expect, it } from 'vitest';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { RESERVED_SLUGS } from './slugs.ts';

describe('reserved slugs', () => {
	const fixed = (folder: string) =>
		readdirSync(fileURLToPath(new URL(`../../routes${folder}`, import.meta.url)), { withFileTypes: true })
			.filter((d) => d.isDirectory() && !d.name.startsWith('[') && !d.name.startsWith('('))
			.map((d) => d.name);

	it('reserves every top-level route, so a short address can never hide one', () => {
		const routes = fixed('');
		expect(routes.length).toBeGreaterThan(10);
		for (const r of routes) expect(RESERVED_SLUGS.has(r), `add "${r}" to RESERVED_SLUGS`).toBe(true);
	});

	it('reserves every page beside /admin/<slug>, so a competition’s own pages are never hidden', () => {
		const routes = fixed('/admin');
		expect(routes).toContain('o');
		for (const r of routes) expect(RESERVED_SLUGS.has(r), `add "${r}" to RESERVED_SLUGS`).toBe(true);
	});
});
