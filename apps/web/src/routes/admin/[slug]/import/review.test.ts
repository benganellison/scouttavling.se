import { describe, expect, it } from 'vitest';
import { decidedRow, leaderAfter, overLimit } from './review.ts';

describe('the patrol leader after the import (review step)', () => {
	const alva = { firstName: 'Alva', lastName: 'Påhittad', troopText: '' };
	const bo = { firstName: 'Bo', lastName: 'Påhittad', troopText: '' };
	const existing = {
		members: [
			{ ...alva, isLeader: true },
			{ ...bo, isLeader: false }
		],
		contactIsLeader: false
	};

	it('is the member the file names, in the file or already in the patrol', () => {
		expect(leaderAfter({ leaderName: 'bo påhittad', members: [alva, bo] }, null)).toEqual({ name: 'Bo Påhittad', from: 'file' });
		expect(leaderAfter({ leaderName: 'Bo Påhittad' }, existing)).toEqual({ name: 'Bo Påhittad', from: 'file' });
	});
	it('is otherwise whoever leads already, if they remain', () => {
		for (const leaderName of [undefined, '', 'Okänd Person']) {
			expect(leaderAfter({ leaderName, members: [bo, alva] }, existing)).toMatchObject({ name: 'Alva Påhittad', from: 'kept' });
			expect(leaderAfter({ leaderName, members: [bo] }, existing)).toMatchObject({ name: null, gone: 'Alva Påhittad' });
			expect(leaderAfter({ leaderName, members: [bo] }, null)).toMatchObject({ name: null });
		}
	});
	it('says what the contact is called when that is the patrol leader: nothing when nobody takes over', () => {
		const same = { ...existing, contactIsLeader: true };
		expect(leaderAfter({ members: [alva] }, same).contactName).toBe('Alva Påhittad');
		expect(leaderAfter({ members: [bo] }, same).contactName).toBeNull();
		expect(leaderAfter({ members: [bo], contactName: 'Kim Testsson' }, same).contactName).toBe('Kim Testsson');
		expect(leaderAfter({ members: [bo] }, existing).contactName).toBeUndefined();
	});
	it('says which name in the file is nobody in the patrol', () => {
		expect(leaderAfter({ leaderName: 'Okänd Person', members: [bo] }, null)).toEqual({ name: null, unmatched: 'Okänd Person' });
		expect(leaderAfter({ leaderName: 'Okänd Person' }, existing)).toEqual({ name: 'Alva Påhittad', from: 'kept', unmatched: 'Okänd Person' });
	});
});

describe('what is sent for a row', () => {
	const file = {
		patrolName: 'Ekorrarna',
		trackText: 'Spårare',
		troop: 'Testkåren',
		contactName: 'Kim Testsson',
		contactPhone: '070-1',
		contactMemberNo: '555',
		members: [{ firstName: 'Alva', lastName: 'Påhittad', troopText: '' }],
		paid: true
	};
	const [present, removed] = [{ id: 'p' }, { id: 'r' }];

	it('says if the patrol is new or updated', () => {
		expect(decidedRow(file, { present: null, removed: null }, undefined)).toEqual({ ...file, action: 'create', patrolId: null });
		expect(decidedRow(file, { present, removed: null }, undefined)).toEqual({ ...file, action: 'update', patrolId: 'p' });
	});
	it('is nothing at all for a removed patrol until somebody chooses', () => {
		expect(decidedRow(file, { present: null, removed }, undefined)).toBeNull();
		expect(decidedRow(file, { present: null, removed }, 'restore')).toEqual({ ...file, action: 'restore', patrolId: 'r' });
	});
	it('has no names or phone numbers of people when the row is skipped', () => {
		expect(decidedRow(file, { present: null, removed }, 'skip')).toEqual({
			patrolName: 'Ekorrarna',
			troop: 'Testkåren',
			contactMemberNo: '555',
			trackText: '',
			paid: null,
			action: 'skip',
			patrolId: 'r'
		});
	});
});

describe('the warning for a full competition', () => {
	const back = { takesSpot: true };
	it('comes when a restored patrol makes it more than the limit', () => {
		expect(overLimit({ max: 10, taken: 10 }, 0, [back])).toBe(11);
		expect(overLimit({ max: 10, taken: 8 }, 2, [back])).toBe(11);
		expect(overLimit({ max: 10, taken: 9 }, 0, [back])).toBeNull();
		expect(overLimit({ max: null, taken: 99 }, 0, [back])).toBeNull();
	});
	it('but not when nothing restored takes a spot', () => {
		expect(overLimit({ max: 10, taken: 10 }, 1, [])).toBeNull();
		expect(overLimit({ max: 10, taken: 10 }, 0, [{ takesSpot: false }])).toBeNull();
	});
});
