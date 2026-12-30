import { describe, expect, it } from 'vitest';
import { conflictAlarmAt, isDecidedByHq, isItemOpen, standingReport, waitsForLead, type ItemOwnership, type ItemReport } from './reports.ts';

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

describe("what is HQ's", () => {
	const score = (over: Partial<NonNullable<ItemOwnership['score']>> = {}) => ({ active: true, fromPhone: true, decision: null, decidedBy: null, ...over });
	it('is every decision not known to be a lead’s', () => {
		for (const decision of ['report', 'hand'] as const) {
			expect(isDecidedByHq({ score: score({ decision, decidedBy: 'hq' }), reported: true })).toBe(true);
			expect(isDecidedByHq({ score: score({ decision }), reported: true })).toBe(true);
			expect(isDecidedByHq({ score: score({ decision, decidedBy: 'lead', fromPhone: false }), reported: false })).toBe(false);
		}
	});
	it('is an undecided score that no report explains', () => {
		expect(isDecidedByHq({ score: score({ fromPhone: false }), reported: true })).toBe(true);
		expect(isDecidedByHq({ score: score(), reported: false })).toBe(true);
	});
	it('is not what still follows the reports, or was never scored', () => {
		expect(isDecidedByHq({ score: score(), reported: true })).toBe(false);
		expect(isDecidedByHq({ score: score({ active: false }), reported: false })).toBe(false);
		expect(isDecidedByHq({ score: null, reported: false })).toBe(false);
	});
});

describe('when HQ is alarmed about a conflict', () => {
	const at = (minutes: number) => new Date(Date.UTC(2027, 4, 15, 10, minutes));
	const alarm = (leadsSeen: number[], hqOnly = false) => conflictAlarmAt({ openedAt: at(0), hqOnly, leadsSeenAt: leadsSeen.map(at) });
	it('at once without a lead, or when only HQ can decide', () => {
		expect(alarm([])).toEqual(at(0));
		expect(alarm([5], true)).toEqual(at(0));
	});
	it('after 15 minutes with a lead in contact', () => {
		expect(alarm([0])).toEqual(at(15));
		expect(alarm([14])).toEqual(at(15));
	});
	it('when the last lead has been quiet for 15 minutes, but never before the conflict', () => {
		expect(alarm([-10])).toEqual(at(5));
		expect(alarm([-10, -4])).toEqual(at(11));
		expect(alarm([-15])).toEqual(at(0));
		expect(alarm([-300])).toEqual(at(0));
	});
	it('it waits for a lead while one is in contact who can decide it', () => {
		const waits = (seen: number[], now: number, hqOnly = false) => waitsForLead({ hqOnly, leadsSeenAt: seen.map(at) }, at(now));
		expect([waits([0], 14), waits([0], 15), waits([], 0), waits([0], 1, true), waits([0, 10], 20)]).toEqual([true, false, false, false, true]);
	});
});
