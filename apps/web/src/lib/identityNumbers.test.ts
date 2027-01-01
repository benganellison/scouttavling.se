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
		for (const s of ['1005121234', '201005121234', '100512–1234', '100512−1234', '2010-05-12: 1234', '1002311234', '1012911234'])
			expect(looksLikePersonnummer(s), s).toBe(true);
		for (const s of ['3000001', '1013121234', '1005321234', '1005001234', '165512121234', '10051212345']) expect(looksLikePersonnummer(s), s).toBe(false);
	});
});

describe('a number in free text', () => {
	const typed = { memberNos: ['3000001'], orgNo: '009900-0010' };
	const MEMBER_NO = 'medlemsnummer';
	const PERSONNUMMER = 'personnummer';
	const LONG = 'sex siffror eller fler i rad';

	it.each([
		['Kim har 3000001 som nummer', MEMBER_NO],
		['Kim har 3 000 001', MEMBER_NO],
		['Kim har 3.000.001', MEMBER_NO],
		['Kim har 300-0001.', MEMBER_NO],
		['Kim har 300−0001', MEMBER_NO],
		['Kim har 300:0001', MEMBER_NO],
		['Kim har 300*0001', MEMBER_NO],
		['Kim har 300;0001', MEMBER_NO],
		['Kim har 300(0001)', MEMBER_NO],
		["Kim har 300'0001", MEMBER_NO],
		['Kim har 300=0001', MEMBER_NO],
		['Kim har 3·0·0·0·0·0·1', MEMBER_NO],
		['Kim har 300          0001', MEMBER_NO],
		['Kim har 300 \n\n 0001', MEMBER_NO],
		['Kim har 3000\u200b001', MEMBER_NO],
		['Kim har 3000\u034f001', MEMBER_NO],
		['Kim har 300\u3164\uffa0\u1160\u115f0001', MEMBER_NO],
		['Kim har \uff13\uff10\uff10\uff10\uff10\uff10\uff11', MEMBER_NO],
		['nr3000001x', MEMBER_NO],
		['En annan: 3000009', LONG],
		['En annan: 300−0009', LONG],
		['En annan: 30 00 00 9', LONG],
		['En annan: 300 2027 0009', LONG],
		['Ring 070-000 00 00', LONG],
		['Den 20270115', LONG],
		['Nummer ٣٠٠٠٠٠١', 'andra skrifttecken'],
		['Född 100512-1234', PERSONNUMMER],
		['Född 2010-05-12-1234', PERSONNUMMER],
		['Född 2010-05-12: 1234', PERSONNUMMER],
		['Född 2010-05-12 (1234)', PERSONNUMMER],
		['Född 2010-05-12−1234', PERSONNUMMER],
		['Född 2010-05-12     1234', PERSONNUMMER],
		['Född 20100512 1234', PERSONNUMMER],
		['Född 2010-051-1234', LONG],
		['Född 2010-05-72 1234', PERSONNUMMER],
		['Född 12/5 2010 1234', PERSONNUMMER],
		// The last four look like a year or a time.
		['Född 2010-05-12: 1985', PERSONNUMMER],
		['Född 2010-05-12 12.34', PERSONNUMMER],
		['Född 2010-05-12 12:60', PERSONNUMMER],
		['Född 2010-05-12 24:34', PERSONNUMMER],
		['Född 2010-05-12 1234:56', PERSONNUMMER],
		['Född 2010-05-12 12:34:56:78', PERSONNUMMER],
		['Född 2010-05-12 12:34, 1234', PERSONNUMMER],
		['Född 2010-05-12 12:34-56:78', PERSONNUMMER],
		['Född 2010-05-12 12:34-1234', PERSONNUMMER],
		['Född 2010-05-12 12:34, 12 34', PERSONNUMMER],
		['Född 10-05-12 12:34', PERSONNUMMER],
		['Född 3 april 2010\u31641234', PERSONNUMMER],
		['En annan: 300, 2027-01-15 12:30, 009', PERSONNUMMER],
		['Född 10.05.12 1985', PERSONNUMMER],
		['Född 12/5 2010-1985', PERSONNUMMER],
		['Född 12 maj 2010-1234', PERSONNUMMER],
		['Född 12 maj 2010, 1234', PERSONNUMMER],
		['Född 15/10 2010 1234', PERSONNUMMER],
		['300−0001 föreslogs 2010-05-12: 1234', MEMBER_NO]
	])('is found in %j', (text, what) => {
		expect(numberInText(text, typed)).toContain(what);
	});

	it.each([
		['Kim har nummer 4711 där', true],
		['Kim har nummer 47 11 där', true],
		['Kim har nummer 47:11 där', true],
		['Kim har nummer 4−711 där', true],
		['Ärende 14711 på listan', false]
	])('is found when the member number is short: %j', (text, found) => {
		expect(!!numberInText(text, { memberNos: ['4711'], orgNo: '' })).toBe(found);
	});

	it.each([
		'Mejl 2027-01-15 från styrelsen',
		'Mejl den 15/1 2027 kl. 10.30',
		'Mejl den 15/1 2027, 10.30',
		'Mejl 15.1.2027',
		'Mejl den 15/10 2027, 12 kårer',
		'Mejl den 15/10 2027, 10.30',
		'Mejl 15.01.2027 10:30',
		'Lägret 2027-01-15–2027-01-17',
		'Mejl 15 januari 2027, 12 personer',
		'Möte 2027-01-15, 12 kårer',
		'Möte 2027-01-15 kl. 10:30',
		'Möte 2027-01-15 10:30',
		'Möte 2027-01-15 9:30',
		'Möte 2027-01-15, 10:30, 12 kårer',
		'Mejl 2027-01-15 10:30:05',
		'Möte 2027-01-15 09:00-16:00',
		'Möte 2027-01-15 09:00 – 16:00',
		'Möte 15/1 2027 09:00:00–16:00:00',
		'Stängd 2027-01-15 21:00 – 2027-01-16 06:30',
		'Mötet 15/1-2027',
		'Mötet 15-01-2027',
		'Mötet 2027/01/15',
		'Möte 10.00-12.30',
		'12 kårer, ärende 2027-123',
		'Dnr 2027/123',
		'Ärende 2027-1234',
		'Ärende 2027:14',
		'Lägret 2026/2027',
		'Cup 2026/27',
		'Åren 2026–2027',
		'Åren 2025, 2026 och 2027',
		'Mars 2027, 12 kårer',
		'Under 2027 20 kårer',
		'Gäller 2027. 14 kårer är med',
		'v. 12, 2027',
		'Fick 100 000 kr',
		'Föreningen 009900-0010 hörde av sig',
		'Föreningen 0099000010 hörde av sig',
		'Inga siffror alls'
	])('is not found in %j', (text) => {
		expect(numberInText(text, typed)).toBeNull();
	});

	it('is found where an ordinary text looks the same as a personnummer', () => {
		for (const s of ['Möte 2027-01-15, 2027', 'Möte 2027-01-15 10.30']) expect(numberInText(s, typed), s).toContain(PERSONNUMMER);
	});

	it('is never repeated in what is said about it', () => {
		for (const s of ['Kim har 3000001', 'En annan: 3000009', 'Född 100512-1234']) expect(numberInText(s, typed)).not.toMatch(/\d/);
	});

	it('doesn’t let a refused organisation number through as the organisation’s own', () => {
		expect(numberInText('Föreningen 811500-0013 hörde av sig', { memberNos: ['3000001'], orgNo: '811500-0013' })).toContain(LONG);
	});

	it('is looked for in a long text without delay', () => {
		const start = performance.now();
		for (const s of ['1 ', '1' + ' '.repeat(50), '2027-', '12.', '2027-01-15 12:30 – ', 'x 2027-01-15 12:30 x'])
			numberInText(`${s.repeat(200_000 / s.length)}x`, typed);
		numberInText('1' + ' '.repeat(200_000), typed);
		expect(performance.now() - start).toBeLessThan(2000);
	});
});
