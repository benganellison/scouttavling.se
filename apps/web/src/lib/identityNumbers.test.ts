import { describe, expect, it } from 'vitest';
import { enteredMemberNo, enteredOrgNo, looksLikePersonnummer, showOrgNo, numberInText } from './identityNumbers.ts';

// Organisation numbers here have a correct check digit and start with 0 or 4, which no real one does.
// The personnummer shapes have a wrong check digit.

describe('an organisation number', () => {
	it('is the same with and without a hyphen', () => {
		expect(enteredOrgNo('009900-0010')).toEqual({ orgNo: '0099000010' });
		expect(enteredOrgNo(' 0099000010 ')).toEqual({ orgNo: '0099000010' });
		expect(enteredOrgNo('449900-0018')).toEqual({ orgNo: '4499000018' });
		expect(showOrgNo('0099000010')).toBe('009900-0010');
	});

	it('has ten digits', () => {
		for (const s of ['', '009900-001', '009900-00100', '16009900-0010', '00990-00010', '0099 000010', 'abcdef-ghij', '٠٠٩٩٠٠٠٠١٠'])
			expect(enteredOrgNo(s), s).toEqual({ error: expect.stringContaining('tio siffror') });
	});

	it('has a correct check digit', () => {
		for (const s of ['009900-0011', '449900-0019', '0099000000']) expect(enteredOrgNo(s), s).toEqual({ error: expect.stringContaining('siffra är fel') });
	});

	it('has a third digit of at least 2, or it is somebody’s personnummer', () => {
		for (const s of ['811500-0013', '100512-1234', '20100512-1234']) expect(enteredOrgNo(s), s).toEqual({ error: expect.stringContaining('enskild firma') });
	});

	it('is never repeated in the explanation', () => {
		for (const s of ['009900-0011', '811500-0013', '100512-1234', '12345']) expect(JSON.stringify(enteredOrgNo(s))).not.toContain(s.slice(0, 5));
	});
});

describe('a member number', () => {
	it('is stored with digits only, however it was pasted', () => {
		for (const s of ['3000001', ' 3000001\n', '3 000 001', '3\u00a0000\u202f001']) expect(enteredMemberNo(s), s).toEqual({ memberNo: '3000001' });
	});

	it('keeps a leading zero, since the login does', () => {
		expect(enteredMemberNo('0300001')).toEqual({ memberNo: '0300001' });
	});

	it('has the form it has at login', () => {
		for (const s of ['', '12', '1234567890123', 'abc', '3000-001', '3000\u200b001', '٣٠٠٠٠٠١', 'a@b.se'])
			expect(enteredMemberNo(s), s).toEqual({ error: expect.stringContaining('bara siffror') });
	});

	it('is refused when it looks like a personnummer, and the explanation says so', () => {
		for (const s of ['1005121234', '100512-1234', '100512+1234', '20100512 1234', '201005121234', '1005721234'])
			expect(enteredMemberNo(s), s).toEqual({ error: expect.stringContaining('personnummer') });
	});
});

describe('looks like a personnummer', () => {
	it('is ten or twelve digits with a possible date, whatever the check digit', () => {
		for (const s of ['1005121234', '201005121234', '100512–1234', '1002311234', '1012911234']) expect(looksLikePersonnummer(s), s).toBe(true);
		for (const s of ['3000001', '1013121234', '1005321234', '1005001234', '165512121234', '10051212345']) expect(looksLikePersonnummer(s), s).toBe(false);
	});
});

describe('a number in free text', () => {
	const typed = { memberNo: '3000001', orgNo: '009900-0010' };

	it('is found however it is written', () => {
		for (const s of [
			'Kim har 3000001 som nummer',
			'Kim har 3 000 001',
			'Kim har 3.000.001',
			'Kim har 300-0001.',
			'Kim har 3000\u200b001',
			'Kim har 3000001',
			'nr3000001x',
			'En annan: 3000009',
			'Född 100512-1234',
			'Född 2010-05-12-1234',
			'Född 20100512 1234',
			'Född 2010-051-1234'
		])
			expect(numberInText(s, typed), s).toBe(true);
	});

	it('is found when the member number is short', () => {
		expect(numberInText('Kim har nummer 4711 där', { memberNo: '4711', orgNo: '' })).toBe(true);
		expect(numberInText('Kim har nummer 47 11 där', { memberNo: '4711', orgNo: '' })).toBe(true);
		expect(numberInText('Ärende 14711 på listan', { memberNo: '4711', orgNo: '' })).toBe(false);
	});

	it('is not a date, a year, a few people or the organisation’s own number', () => {
		for (const s of [
			'Mejl 2027-01-15 från styrelsen',
			'Mejl den 15/1 2027 kl. 10.30',
			'Mejl 15.1.2027',
			'12 kårer, ärende 2027-123',
			'Lägret 2026/2027',
			'Åren 2026–2027',
			'Föreningen 009900-0010 hörde av sig',
			'Föreningen 0099000010 hörde av sig',
			'Inga siffror alls'
		])
			expect(numberInText(s, typed), s).toBe(false);
	});

	it('doesn’t let a refused organisation number through as the organisation’s own', () => {
		expect(numberInText('Föreningen 811500-0013 hörde av sig', { memberNo: '3000001', orgNo: '811500-0013' })).toBe(true);
	});
});
