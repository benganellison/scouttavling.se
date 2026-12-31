import { describe, expect, it } from 'vitest';
import { matchExisting, matchRows, parseImportPayload, stillAsReviewed } from './validate.ts';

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
	action: 'create',
	patrolId: null,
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
		const res = parseImportPayload({
			rows: [{ patrolName: 'Ekorrarna', trackText: '', contactName: '', paid: null, action: 'create', patrolId: null }],
			createTracks: []
		});
		expect(res.ok && res.payload.rows[0]).toEqual({ patrolName: 'Ekorrarna', trackText: '', contactName: '', paid: null, action: 'create', patrolId: null });
	});

	it('rejects garbage', () => {
		expect(parseImportPayload('{not json').ok).toBe(false);
		expect(parseImportPayload(null).ok).toBe(false);
		expect(parseImportPayload({ rows: 'x', createTracks: [] }).ok).toBe(false);
	});

	it("refuses birth data in the patrol leader's name, even past the browser", () => {
		expect(parseImportPayload({ rows: [row({ leaderName: 'Alva Påhittad' })], createTracks: [] }).ok).toBe(true);
		expect(parseImportPayload({ rows: [row({ leaderName: 'Alva Påhittad 2012' })], createTracks: [] }).ok).toBe(false);
	});
});

describe('a page opened before rows said what to do with them', () => {
	it('is told to reload, also when only one row lacks it', () => {
		const { action: _, patrolId: __, ...old } = row();
		for (const rows of [[old], [row(), old]]) {
			expect(parseImportPayload({ rows, createTracks: [] })).toEqual({ ok: false, message: expect.stringMatching(/Ladda om.*Ingenting har importerats/) });
		}
	});
	it('no other choices than the four', () => {
		expect(parseImportPayload({ rows: [row({ action: 'delete' })], createTracks: [] }).ok).toBe(false);
		expect(parseImportPayload({ rows: [row({ patrolId: 'x' })], createTracks: [] }).ok).toBe(false);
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

describe('matchRows: rows that match a removed patrol', () => {
	const patrol = (id: string, name: string, troop = '', contactMemberNo: string | null = null) => ({ id, name, troop, contactMemberNo });
	const file = (patrolName: string, troop = '', contactMemberNo = '') => ({ patrolName, troop, contactMemberNo });
	const ids = (...a: Parameters<typeof matchRows>) => matchRows(...a).map((m) => [m.present?.id ?? null, m.removed?.id ?? null]);

	it('are found by the same rules as present ones', () => {
		const removed = [patrol('r1', 'Ekorrarna', 'Testkåren', '555'), patrol('r2', 'Vargarna', 'Testkåren')];
		expect(ids([file('ekorrarna', 'Annankåren', '555'), file('Vargarna', 'testkåren')], [], removed)).toEqual([
			[null, 'r1'],
			[null, 'r2']
		]);
		expect(ids([file('Vargarna')], [], removed)).toEqual([[null, 'r2']]);
		expect(ids([file('Vargarna', 'Annankåren')], [], removed)).toEqual([[null, null]]);
	});
	it('a present patrol wins, whichever row comes first', () => {
		const present = [patrol('p', 'Vargarna', 'Testkåren')];
		const removed = [patrol('r', 'Vargarna', 'Testkåren')];
		expect(ids([file('Vargarna', 'Testkåren')], present, removed)).toEqual([['p', null]]);
		expect(ids([file('Vargarna', 'Testkåren'), file('Vargarna', 'Testkåren')], present, removed)).toEqual([
			['p', null],
			[null, 'r']
		]);
	});
	it('several removed ones are no reason to add a duplicate without asking: the latest removed (first) is offered', () => {
		const removed = [patrol('late', 'Vargarna', 'Testkåren'), patrol('early', 'Vargarna', 'Testkåren'), patrol('other', 'Vargarna', 'Annankåren')];
		expect(ids([file('Vargarna', 'Testkåren')], [], removed)).toEqual([[null, 'late']]);
		expect(ids([file('Vargarna', 'Annankåren')], [], removed)).toEqual([[null, 'other']]);
		expect(ids([file('Vargarna')], [], removed)).toEqual([[null, 'late']]);
	});
});

describe('stillAsReviewed', () => {
	const p = { id: 'p' };
	const other = { id: 'q' };
	it.each([
		['create', null, { present: null, removed: null }, true],
		// The same file sent twice: the second one updates what the first one made.
		['create', null, { present: p, removed: null }, true],
		['create', null, { present: null, removed: p }, false],
		['update', 'p', { present: p, removed: null }, true],
		['update', 'p', { present: other, removed: null }, false],
		['update', 'p', { present: null, removed: p }, false],
		['update', 'p', { present: null, removed: null }, false],
		['restore', 'p', { present: null, removed: p }, true],
		['restore', 'p', { present: p, removed: null }, false],
		['restore', 'p', { present: null, removed: other }, false],
		['restore', 'p', { present: null, removed: null }, false],
		['skip', 'p', { present: null, removed: p }, true],
		['skip', 'p', { present: p, removed: null }, false],
		['skip', 'p', { present: null, removed: null }, false]
	] as const)('%s %s against %o: %s', (action, patrolId, now, same) => {
		expect(stillAsReviewed({ action, patrolId }, now)).toBe(same);
	});
});
