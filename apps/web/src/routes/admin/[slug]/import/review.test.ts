import { describe, expect, it } from 'vitest';
import { leaderAfter } from './review.ts';

describe('the patrol leader after the import (review step)', () => {
	const alva = { firstName: 'Alva', lastName: 'Påhittad' };
	const bo = { firstName: 'Bo', lastName: 'Påhittad' };
	const existing = { members: [alva, bo], leaderName: 'Alva Påhittad' };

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
	it('says which name in the file is nobody in the patrol', () => {
		expect(leaderAfter({ leaderName: 'Okänd Person', members: [bo] }, null)).toEqual({ name: null, unmatched: 'Okänd Person' });
		expect(leaderAfter({ leaderName: 'Okänd Person' }, existing)).toEqual({ name: 'Alva Påhittad', from: 'kept', unmatched: 'Okänd Person' });
	});
});
