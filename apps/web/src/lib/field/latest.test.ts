import { describe, expect, it } from 'vitest';
import { Latest } from './latest.ts';

describe('Latest', () => {
	it('a read started before a write never replaces the one made after it', async () => {
		let stored = 'before';
		const finish: (() => void)[] = [];
		let shown = '';
		const latest = new Latest(
			() => {
				const value = stored;
				return new Promise<string>((resolve) => finish.push(() => resolve(value)));
			},
			(v) => (shown = v)
		);
		const live = latest.read(); // a liveQuery under way
		stored = 'after';
		const refreshed = latest.refresh();
		finish[1]();
		await refreshed;
		expect(shown).toBe('after');
		finish[0]();
		latest.apply(await live);
		expect(shown).toBe('after');
	});

	it('later reads are shown', async () => {
		let stored = 1;
		let shown = 0;
		const latest = new Latest(
			async () => stored,
			(v) => (shown = v)
		);
		await latest.refresh();
		stored = 2;
		latest.apply(await latest.read());
		expect(shown).toBe(2);
	});
});
