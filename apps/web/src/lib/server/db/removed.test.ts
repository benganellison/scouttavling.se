/** Raw SQL is out of reach for the lint rule about removed patrols and members (eslint.config.js), so it is searched for here. */
import { globSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const src = fileURLToPath(new URL('../../../', import.meta.url));
const TABLE = /\b(from|join|update|into)\s+"?(patrol|member)"?(?![\w-])/i;

describe('raw SQL', () => {
	it('never names the tables patrol and member, which hold removed ones too', () => {
		const files = globSync('**/*.{ts,svelte}', { cwd: src }).filter((f) => !f.endsWith('.test.ts'));
		expect(files.length).toBeGreaterThan(100);
		const hits = files.flatMap((f) =>
			readFileSync(src + f, 'utf8')
				.split('\n')
				.flatMap((line, i) => (TABLE.test(line) && !/^\s*(\/?\*|\/\/)/.test(line) ? [`${f}:${i + 1}: ${line.trim()}`] : []))
		);
		expect(hits).toEqual([]);
	});

	it('is recognised by the search', () => {
		expect(TABLE.test('select 1 from patrol p')).toBe(true);
		expect(TABLE.test('left join "member" m')).toBe(true);
		expect(TABLE.test('select 1 from patrol_present')).toBe(false);
	});
});
