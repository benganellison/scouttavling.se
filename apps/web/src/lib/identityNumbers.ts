/**
 * Organisation numbers and member numbers as people type them, for what is stored before anybody has logged in
 * with it. Pure. No explanation repeats the number, so that a refused one can't reach a log or a page through it.
 */

/** A member number, in exactly the form that login stores (scoutid.ts): accounts are found by the same text. */
export const MEMBER_NO = /^\d{3,12}$/;

/** What was typed without the spaces, also those from a paste (no-break spaces). */
export const withoutSpaces = (s: string) => s.replace(/\s+/g, '');

/**
 * Ten or twelve digits with a possible date, or a coordination number (day + 60), however they are separated. The
 * check digit doesn't matter: a mistyped personnummer is still somebody's.
 */
export function looksLikePersonnummer(s: string): boolean {
	const m = /^(?:18|19|20)?\d{2}(\d{2})(\d{2})\d{4}$/.exec(s.normalize('NFKC').replace(/[\s+\p{Pd}]/gu, ''));
	if (!m) return false;
	const [month, day] = [Number(m[1]), Number(m[2])];
	return month >= 1 && month <= 12 && ((day >= 1 && day <= 31) || (day >= 61 && day <= 91));
}

/** The member number to store, or why not. A leading zero is kept: login keeps it too. */
export function enteredMemberNo(typed: string): { memberNo: string } | { error: string } {
	if (looksLikePersonnummer(typed)) return { error: 'Det här ser ut som ett personnummer. Skriv personens medlemsnummer i Scoutnet.' };
	const memberNo = withoutSpaces(typed);
	return MEMBER_NO.test(memberNo) ? { memberNo } : { error: 'Skriv ett medlemsnummer (bara siffror).' };
}

/** The Luhn check digit, which organisation numbers end with. */
function checkDigitOk(digits: string): boolean {
	const sum = [...digits].reverse().reduce((n, c, i) => {
		const d = Number(c) * (i % 2 ? 2 : 1);
		return n + (d > 9 ? d - 9 : d);
	}, 0);
	return sum % 10 === 0;
}

/** The organisation number to store (ten digits without a hyphen), or why not. */
export function enteredOrgNo(typed: string): { orgNo: string } | { error: string } {
	const s = typed.trim();
	const orgNo = s.replace('-', '');
	const tenDigits = /^\d{6}-?\d{4}$/.test(s);
	// The third digit tells it from a personnummer, where it is part of the month.
	if (looksLikePersonnummer(s) || (tenDigits && Number(orgNo[2]) < 2))
		return { error: 'Det här är inte en organisations nummer. En enskild firma har ett personnummer och kan inte läggas till.' };
	if (!tenDigits) return { error: 'Skriv organisationsnumret med tio siffror, med eller utan bindestreck.' };
	return checkDigitOk(orgNo) ? { orgNo } : { error: 'Numret stämmer inte: någon siffra är fel.' };
}

/** 0099000010 → 009900-0010. */
export const showOrgNo = (orgNo: string) => `${orgNo.slice(0, 6)}-${orgNo.slice(6)}`;

/** What people put between the digits of one number. */
const GAP = String.raw`[\s.,/+_\p{Pd}]{0,3}`;
const alone = (digits: string) => new RegExp(String.raw`(?<!\p{Nd})${[...digits].join(GAP)}(?!\p{Nd})`, 'gu');
/** A date, two years or a case number such as 2027-123, unless it is the beginning of a personnummer. */
const HARMLESS = new RegExp(
	String.raw`(?<!\p{Nd})(?:(?:19|20)\d\d-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])|(?:0?[1-9]|[12]\d|3[01])[./] ?(?:0?[1-9]|1[0-2])[. ] ?(?:19|20)\d\d|(?:19|20)\d\d-\d{1,3}|(?:19|20)\d\d ?[/\p{Pd}] ?(?:19|20)\d\d)(?!\p{Nd}|${GAP}\p{Nd}{4}(?!\p{Nd}))`,
	'gu'
);
const LONG_NUMBER = new RegExp(String.raw`\p{Nd}(?:${GAP}\p{Nd}){5,}`, 'u');

/**
 * Whether free text that is kept, such as a reason in the audit log, holds the member number typed beside it or
 * anything that could be one or a personnummer: six digits or more that are not a date, two years, a case number or the organisation's number.
 */
export function numberInText(text: string, typed: { memberNo: string; orgNo: string }): boolean {
	// Invisible characters between the digits hide nothing.
	const t = text.normalize('NFKC').replace(/\p{Cf}/gu, '');
	const memberNo = typed.memberNo.normalize('NFKC').replace(/[^\p{Nd}]/gu, '');
	if (memberNo.length >= 3 && memberNo.length <= 12 && alone(memberNo).test(t)) return true;
	const org = enteredOrgNo(typed.orgNo);
	const rest = ('orgNo' in org ? t.replace(alone(org.orgNo), ' x ') : t).replace(HARMLESS, ' x ');
	return LONG_NUMBER.test(rest);
}
