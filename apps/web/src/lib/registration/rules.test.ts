import { describe, expect, it } from 'vitest';
import {
	canEditRegistration,
	dayMonth,
	readForm,
	registrationWindow,
	stepOf,
	validateManage,
	validateRegistration,
	windowText,
	type WindowInput,
	contactNotice
} from './rules.ts';
import { RateLimiter } from '../server/rateLimit.ts';

const TRACK = '0190f3a0-0000-4000-8000-000000000001';
const base: WindowInput = {
	status: 'live',
	registrationOpen: true,
	registrationOpensOn: '2027-02-01',
	registrationClosesOn: '2027-05-01',
	endDate: '2027-05-15',
	maxPatrols: 10,
	patrolCount: 3,
	today: '2027-03-01'
};
const valid = {
	patrolName: 'Uttrarna',
	troop: 'Ekbackens scoutkår',
	trackId: TRACK,
	members: [
		{ firstName: 'Alva', lastName: 'Ek', isLeader: true },
		{ firstName: 'Noah', lastName: 'Lind', isLeader: false }
	],
	contactIsLeader: false,
	contactName: 'Maria Ek',
	contactPhone: '070-123 45 67',
	contactEmail: 'Maria@Example.org'
};

describe('registrationWindow', () => {
	it('is open inside the window with spots left', () => {
		const w = registrationWindow(base);
		expect(w.state).toBe('open');
		expect(w.spotsLeft).toBe(7);
		expect(canEditRegistration(w.state)).toBe(true);
	});
	it('is not yet open before the opening day, and says when', () => {
		const w = registrationWindow({ ...base, today: '2027-01-31' });
		expect(w.state).toBe('not_yet');
		expect(windowText(w, '2027-01-31')).toBe('Anmälan öppnar 1 feb');
		expect(windowText(w, '2026-10-20')).toBe('Anmälan öppnar 1 feb 2027');
	});
	it('opening and closing days are inclusive', () => {
		expect(registrationWindow({ ...base, today: '2027-02-01' }).state).toBe('open');
		expect(registrationWindow({ ...base, today: '2027-05-01' }).state).toBe('open');
		expect(registrationWindow({ ...base, today: '2027-05-02' }).state).toBe('closed');
	});
	it('without a close date it closes after the last competition day', () => {
		const i = { ...base, registrationClosesOn: null };
		expect(registrationWindow({ ...i, today: '2027-05-15' }).state).toBe('open');
		expect(registrationWindow({ ...i, today: '2027-05-16' }).state).toBe('closed');
	});
	it('is full at max patrols, but the contact may still edit', () => {
		const w = registrationWindow({ ...base, patrolCount: 10 });
		expect(w.state).toBe('full');
		expect(w.spotsLeft).toBe(0);
		expect(windowText(w, base.today)).toBe('Tävlingen är fullbokad');
		expect(canEditRegistration(w.state)).toBe(true);
	});
	it('unlimited when maxPatrols is null', () => {
		expect(registrationWindow({ ...base, maxPatrols: null, patrolCount: 999 })).toMatchObject({ state: 'open', spotsLeft: null });
	});
	it('the switch, draft and closed status win over dates', () => {
		expect(registrationWindow({ ...base, registrationOpen: false }).state).toBe('disabled');
		expect(registrationWindow({ ...base, status: 'draft' }).state).toBe('draft');
		expect(registrationWindow({ ...base, status: 'closed' }).state).toBe('closed');
		expect(windowText(registrationWindow({ ...base, registrationOpen: false }), base.today)).toBe('Anmälan är stängd');
		expect(canEditRegistration('closed')).toBe(false);
	});
	it('dayMonth formats Swedish short dates', () => {
		expect(dayMonth('2027-05-15')).toBe('15 maj');
	});
});

describe('validateRegistration', () => {
	it('accepts a valid registration and normalises email', () => {
		const r = validateRegistration(valid, [TRACK]);
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.data.contactEmail).toBe('maria@example.org');
	});
	it('rejects a class that isn’t there', () => {
		const r = validateRegistration({ ...valid, trackId: '0190f3a0-0000-4000-8000-000000000999' }, [TRACK]);
		expect(r.ok).toBe(false);
		if (!r.ok) expect(r.errors.trackId).toBe('Välj en annan klass: den här finns inte längre.');
	});
	it('reports field errors with step-mapped keys', () => {
		const r = validateRegistration(
			{ ...valid, patrolName: 'A', members: [{ firstName: 'Alva', lastName: '', isLeader: true }], contactPhone: '12', contactEmail: 'nope' },
			[TRACK]
		);
		expect(r.ok).toBe(false);
		if (r.ok) return;
		expect(Object.keys(r.errors).sort()).toEqual(['contactEmail', 'contactPhone', 'member_0_lastName', 'patrolName']);
		expect(stepOf('patrolName')).toBe(1);
		expect(stepOf('member_0_lastName')).toBe(2);
		expect(stepOf('contactEmail')).toBe(3);
	});
	it('needs at least one member and at most 12', () => {
		const none = validateRegistration({ ...valid, members: [] }, [TRACK]);
		expect(!none.ok && none.errors.members).toBe('Lägg till minst en scout');
		const many = validateRegistration({ ...valid, members: Array.from({ length: 13 }, () => ({ firstName: 'A', lastName: 'B', isLeader: false })) }, [TRACK]);
		expect(!many.ok && many.errors.members).toMatch(/Högst 12/);
	});
	it('accepts international mobile numbers', () => {
		expect(validateRegistration({ ...valid, contactPhone: '+46 70 123 45 67' }, [TRACK]).ok).toBe(true);
	});
	it('never carries birth data or personnummer fields', () => {
		const f = new FormData();
		for (const [k, v] of Object.entries({ ...valid, personnummer: '20100101-1234', birthDate: '2010-01-01' })) if (typeof v === 'string') f.set(k, v);
		f.append('firstName', 'Alva');
		f.append('lastName', 'Ek');
		f.append('firstName', '');
		f.append('lastName', '');
		f.set('leader', '0');
		const raw = readForm(f);
		expect(raw.members).toEqual([{ firstName: 'Alva', lastName: 'Ek', isLeader: true }]);
		const r = validateRegistration(raw, [TRACK]);
		expect(r.ok).toBe(true);
		if (r.ok) expect(JSON.stringify(r.data)).not.toMatch(/personnummer|birth|1234/);
	});
	it('validateManage checks members and contact only', () => {
		expect(validateManage({ ...valid, patrolName: '', troop: '', trackId: '' }).ok).toBe(true);
	});
});

describe('the patrol leader', () => {
	const members = [
		{ firstName: 'Alva', lastName: 'Ek', isLeader: false },
		{ firstName: 'Noah', lastName: 'Lind', isLeader: false }
	];
	/** The form as a browser posts it, with a blank row first. */
	const posted = (over: Record<string, string>) => {
		const f = new FormData();
		for (const [id, first, last] of [
			['', '', ''],
			['id-1', 'Alva', 'Ek'],
			['id-2', 'Noah', 'Lind']
		]) {
			f.append('memberId', id);
			f.append('firstName', first);
			f.append('lastName', last);
		}
		for (const [k, v] of Object.entries(over)) f.set(k, v);
		return readForm(f);
	};

	it('must be chosen to register, and the error says so in the step with the scouts', () => {
		const r = validateRegistration({ ...valid, members }, [TRACK]);
		expect(!r.ok && r.errors).toEqual({ leader: 'Välj vem av scouterna som är patrulledare' });
		expect(stepOf('leader')).toBe(2);
		// Without scouts there is nobody to choose: one error is enough.
		const none = validateRegistration({ ...valid, members: [] }, [TRACK]);
		expect(!none.ok && Object.keys(none.errors)).toEqual(['members']);
	});

	it('is read from the row that was marked, also after a blank row', () => {
		expect(posted({ leader: '2' }).members).toEqual([
			{ id: 'id-1', firstName: 'Alva', lastName: 'Ek', isLeader: false },
			{ id: 'id-2', firstName: 'Noah', lastName: 'Lind', isLeader: true }
		]);
		for (const leader of ['0', '7', 'x', '']) expect(posted({ leader }).members.some((m) => m.isLeader)).toBe(false);
		expect(posted({}).members.some((m) => m.isLeader)).toBe(false);
	});

	it('as the contact: no name is asked for, and none is passed on; phone and email are', () => {
		const same = validateRegistration({ ...valid, contactIsLeader: true, contactName: 'Kvar i fältet' }, [TRACK]);
		expect(same.ok && same.data).toMatchObject({ contactIsLeader: true, contactName: '', contactPhone: '070-123 45 67' });
		const noPhone = validateRegistration({ ...valid, contactIsLeader: true, contactName: '', contactPhone: '' }, [TRACK]);
		expect(!noPhone.ok && Object.keys(noPhone.errors)).toEqual(['contactPhone']);
	});

	it('no longer the contact: the name is asked for again', () => {
		const r = validateManage({ ...valid, contactIsLeader: false, contactName: '' });
		expect(!r.ok && r.errors).toEqual({ contactName: 'Skriv kontaktpersonens namn' });
	});

	it('is needed in the manage form only when the contact is to be that person', () => {
		expect(validateManage({ ...valid, members }).ok).toBe(true);
		const r = validateManage({ ...valid, members, contactIsLeader: true });
		expect(!r.ok && Object.keys(r.errors)).toEqual(['leader']);
	});
});

describe('RateLimiter', () => {
	it('allows `limit` hits per window per key', () => {
		const l = new RateLimiter(10, 3600_000);
		for (let i = 0; i < 10; i++) expect(l.hit('1.2.3.4', 1000 + i)).toBe(true);
		expect(l.hit('1.2.3.4', 2000)).toBe(false);
		expect(l.blocked('1.2.3.4', 2000)).toBe(true);
		expect(l.hit('5.6.7.8', 2000)).toBe(true);
		expect(l.hit('1.2.3.4', 1000 + 3600_000 + 1)).toBe(true);
	});
});

it("a new contact is told what is still the former contact's", () => {
	const said = (left: Parameters<typeof contactNotice>[1]) => contactNotice('Noah Lind', left);
	expect(said(['phone', 'email'])).toBe(
		'Kontaktpersonen är nu Noah Lind. Mobilnumret och e-postadressen är kvar från den förra kontaktpersonen. Kontrollera att de stämmer.'
	);
	expect(said(['phone'])).toContain('Mobilnumret är kvar från den förra kontaktpersonen. Kontrollera att det stämmer.');
	expect(said(['email'])).toContain('E-postadressen är kvar från den förra kontaktpersonen. Kontrollera att den stämmer.');
});
