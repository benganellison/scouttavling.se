import { describe, expect, it } from 'vitest';
import { leaderAfter } from './review.ts';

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
