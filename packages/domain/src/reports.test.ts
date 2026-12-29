import { describe, expect, it } from 'vitest';
import { isItemOpen, standingReport, type ItemReport } from './reports.ts';

const rep = (points: number, over: Partial<ItemReport> = {}): ItemReport => ({ points, stylePoints: 0, state: 'active', settled: false, ...over });
const val = (points: number) => ({ points, stylePoints: 0 });

describe('reports: before a decision', () => {
	it('the first active report stands', () => {
		expect(standingReport([rep(8, { state: 'withdrawn' }), rep(5), rep(3)])?.points).toBe(5);
		expect(standingReport([rep(8, { state: 'withdrawn' })])).toBeNull();
	});
	it('only differing active reports are open', () => {
		const open = (...reports: ItemReport[]) => isItemOpen({ score: val(8), decision: null, reports });
		expect(open(rep(8))).toBe(false);
		expect(open(rep(8), rep(8))).toBe(false);
		expect(open(rep(8), rep(5))).toBe(true);
		expect(open(rep(8), rep(5, { state: 'withdrawn' }))).toBe(false);
		expect(open(rep(8), rep(8, { stylePoints: 1 }))).toBe(true);
	});
});

describe('reports: after a decision', () => {
	const open = (decision: 'report' | 'hand', score: number | null, ...reports: ItemReport[]) =>
		isItemOpen({ score: score === null ? null : val(score), decision, reports });
	const settled = { settled: true };
	it('what was decided about stays decided', () => {
		expect(open('report', 5, rep(8, settled), rep(5, settled))).toBe(false);
		expect(open('hand', null, rep(8, settled))).toBe(false);
	});
	it('a later report opens it only when it differs', () => {
		expect(open('hand', 5, rep(5))).toBe(false);
		expect(open('hand', 5, rep(6))).toBe(true);
		expect(open('hand', null, rep(6))).toBe(true);
	});
	it('withdrawing the chosen report opens it, unless another report agrees', () => {
		const gone = { state: 'withdrawn' } as const;
		expect(open('report', 5, rep(8, settled), rep(5, gone))).toBe(true);
		expect(open('report', 5, rep(5, settled), rep(5, gone))).toBe(false);
		expect(open('report', 5, rep(5, settled), rep(8, gone))).toBe(false);
		expect(open('hand', 5, rep(5, gone))).toBe(false);
	});
});
