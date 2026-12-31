import { describe, expect, it } from 'vitest';
import { leaderAfter, matchExisting, parseImportPayload } from './validate.ts';

const row = (over: Record<string, unknown> = {}) => ({
	patrolName: 'Ekorrarna',
	trackText: 'Upptäckare',
	troop: 'Påhittade scoutkåren',
	contactName: 'Kim Testsson',
	contactPhone: '070-123 45 67',
	contactEmail: 'kim@example.org',
	contactMemberNo: '1234567',
	members: [{ firstName: 'Alva', lastName: 'Påhitt', troopText: '' }],
	paid: false,
	...over
});

describe('parseImportPayload', () => {
	it('accepts a well-formed payload (JSON string or object)', () => {
		const p = { rows: [row()], createTracks: ['Ledare/Rover'] };
		expect(parseImportPayload(JSON.stringify(p))).toMatchObject({ ok: true });
		const res = parseImportPayload(p);
		expect(res.ok && res.payload.rows[0].patrolName).toBe('Ekorrarna');
	});

	it('rejects unknown fields on rows, members and the payload', () => {
		expect(parseImportPayload({ rows: [row({ personnummer: '20100101-1234' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ birthYear: 2010 })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ members: [{ firstName: 'A', lastName: 'B', troopText: '', born: '2010' }] })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row()], createTracks: [], extra: 1 }).ok).toBe(false);
	});

	it('rejects personnummer-looking values in free text', () => {
		expect(parseImportPayload({ rows: [row({ contactName: 'Kim 201001011234' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ members: [{ firstName: 'Alva', lastName: '100101-1234', troopText: '' }] })], createTracks: [] }).ok).toBe(false);
		// A normal mobile number is fine.
		expect(parseImportPayload({ rows: [row({ contactPhone: '0701234567' })], createTracks: [] }).ok).toBe(true);
	});

	it('requires names, valid emails and member numbers', () => {
		expect(parseImportPayload({ rows: [row({ patrolName: '  ' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ contactEmail: 'not-an-email' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ contactMemberNo: '12a' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ paid: 'ja' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [], createTracks: [] }).ok).toBe(false);
	});

	it('tells a field that is left out (no column) from an empty one', () => {
		const res = parseImportPayload({ rows: [{ patrolName: 'Ekorrarna', trackText: '', contactName: '', paid: null }], createTracks: [] });
		expect(res.ok && res.payload.rows[0]).toEqual({ patrolName: 'Ekorrarna', trackText: '', contactName: '', paid: null });
	});

	it('rejects garbage', () => {
		expect(parseImportPayload('{not json').ok).toBe(false);
		expect(parseImportPayload(null).ok).toBe(false);
		expect(parseImportPayload({ rows: 'x', createTracks: [] }).ok).toBe(false);
	});
});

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
	it('refuses birth data in the name, even past the browser', () => {
		expect(parseImportPayload({ rows: [row({ leaderName: 'Alva Påhittad' })], createTracks: [] }).ok).toBe(true);
		expect(parseImportPayload({ rows: [row({ leaderName: 'Alva Påhittad 2012' })], createTracks: [] }).ok).toBe(false);
	});
});

describe('member fields', () => {
	it('refuses any digit in a member field (birth dates, ages), even past the browser', () => {
		for (const m of [
			{ firstName: 'Elsa', lastName: 'Ek 2012', troopText: '' },
			{ firstName: 'Elsa', lastName: 'Ek', troopText: '12 år' },
			{ firstName: 'Elsa', lastName: 'Ek', troopText: '-05-03' }
		]) {
			expect(parseImportPayload(JSON.stringify({ rows: [row({ members: [m] })], createTracks: [] })).ok, JSON.stringify(m)).toBe(false);
		}
		expect(parseImportPayload(JSON.stringify({ rows: [row()], createTracks: [] })).ok).toBe(true);
	});
});

describe('matchExisting', () => {
	const existing = [
		{ id: 'a', name: 'Ekorrarna', troop: 'Granlidens scoutkår', contactMemberNo: '999' },
		{ id: 'b', name: 'Ekorrarna', troop: 'Ekbackens scoutkår', contactMemberNo: '1234567' },
		{ id: 'c', name: 'Lodjuren', troop: '', contactMemberNo: null },
		{ id: 'd', name: 'Vargarna', troop: 'Granlidens scoutkår', contactMemberNo: null }
	];
	it('prefers member number + name', () => {
		expect(matchExisting({ patrolName: 'ekorrarna', contactMemberNo: '1234567', troop: '' }, existing)?.id).toBe('b');
	});
	it('then name + kår', () => {
		expect(matchExisting({ patrolName: 'Ekorrarna', contactMemberNo: '', troop: 'granlidens scoutkår' }, existing)?.id).toBe('a');
		expect(matchExisting({ patrolName: 'Ekorrarna', contactMemberNo: '555', troop: 'Ekbackens scoutkår' }, existing)?.id).toBe('b');
	});
	it('the name alone only when there is one such patrol and the kår does not contradict', () => {
		expect(matchExisting({ patrolName: 'Lodjuren ', contactMemberNo: '555', troop: 'Sjöviks scoutkår' }, existing)?.id).toBe('c');
		expect(matchExisting({ patrolName: 'Vargarna', contactMemberNo: '', troop: '' }, existing)?.id).toBe('d');
		// Same name, another kår: a different patrol.
		expect(matchExisting({ patrolName: 'Vargarna', contactMemberNo: '', troop: 'Tallbergets scoutkår' }, existing)).toBeNull();
		// Two patrols with the name and no way to tell which: new.
		expect(matchExisting({ patrolName: 'Ekorrarna', contactMemberNo: '', troop: '' }, existing)).toBeNull();
	});
	it('returns null for new patrols', () => {
		expect(matchExisting({ patrolName: 'Bävrarna', contactMemberNo: '', troop: '' }, existing)).toBeNull();
	});
});
