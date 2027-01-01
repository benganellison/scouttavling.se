import { describe, expect, it } from 'vitest';
import type { Actor } from './audit.ts';
import { keptReason } from './keptReason.ts';

const kept = (typed: unknown) => keptReason(typed, { memberNos: [] });

describe('a reason to keep', () => {
	it('is trimmed', () => {
		expect(kept('  Ägaren har slutat \n')).toEqual({ reason: 'Ägaren har slutat' });
	});

	it.each([
		['missing', undefined],
		['a file', new File(['Ägaren har slutat'], 'anledning.txt')],
		['several fields', ['Ägaren har slutat', 'Ägaren har slutat']],
		['too short', ' Slutat    '],
		['filled out with invisible characters', 'Slutat\u200b\u200b\u200b\u200b\u200b']
	])('is refused when it is %s', (_what, typed) => {
		expect(kept(typed)).toEqual({ error: 'Skriv en anledning (minst 10 tecken).' });
	});

	it('is at most 500 characters', () => {
		expect(kept('å'.repeat(500))).toEqual({ reason: 'å'.repeat(500) });
		expect(kept('å'.repeat(501))).toEqual({ error: 'Anledningen får vara högst 500 tecken.' });
	});

	it('is the only text that a site admin can be logged with', () => {
		const r = kept('Ägaren har slutat');
		if ('error' in r) throw new Error(r.error);
		const actor: Actor = { kind: 'site_admin', userId: 'u', reason: r.reason };
		// @ts-expect-error -- text that hasn't been checked
		const unchecked: Actor = { kind: 'site_admin', userId: 'u', reason: 'Ägaren har slutat' };
		expect(unchecked).toEqual(actor);
	});
});
