import { describe, expect, it } from 'vitest';
import { conflictWaitState, nextCheck } from './live.ts';

const now = Date.parse('2027-05-15T10:00:00Z');
const at = (s: number) => new Date(now + s * 1000);

describe('nextCheck', () => {
	it('is the delay to the earliest time', () => {
		expect(nextCheck([at(90), null, at(30)], now)).toEqual({ inMs: 30_000 });
	});
	it('is null when nothing is coming, and never negative', () => {
		expect(nextCheck([], now)).toBeNull();
		expect(nextCheck([null], now)).toBeNull();
		expect(nextCheck([at(-5)], now)).toEqual({ inMs: 0 });
	});
});

describe('conflictWaitState', () => {
	it('says who an open conflict waits for', () => {
		const c = { hqOnly: false, waitsForLead: true, alarmAt: at(1) };
		expect(conflictWaitState(c, now)).toBe('waiting');
		expect(conflictWaitState({ ...c, alarmAt: at(0) }, now)).toBe('late');
		expect(conflictWaitState({ ...c, waitsForLead: false, alarmAt: at(-60) }, now)).toBe('alone');
		expect(conflictWaitState({ hqOnly: true, waitsForLead: false, alarmAt: at(-60) }, now)).toBe('hq');
	});
});
