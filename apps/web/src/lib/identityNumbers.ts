/**
 * Organisation numbers and member numbers as people type them, for what is stored before anybody has logged in
 * with it. Pure. No explanation repeats the number, so that a refused one can't reach a log or a page through it.
 */

/** A member number, in exactly the form that login stores (scoutid.ts): accounts are found by the same text. */
export const MEMBER_NO = /^\d{3,12}$/;

/** What was typed without the spaces, also those from a paste (no-break spaces). */
export const withoutSpaces = (s: string) => s.replace(/\s+/g, '');

/** What shows of the text: zero-width characters, blank letters and the like are left out. */
export const withoutInvisible = (s: string) => s.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');

/** What may stand between the digits of one number: anything but letters and digits. */
const GAP = String.raw`[^\p{L}\p{Nd}]*`;

/**
 * Ten or twelve digits with a possible date, or a coordination number (day + 60), however they are separated. The
 * check digit doesn't matter: a mistyped personnummer is still somebody's.
 */
export function looksLikePersonnummer(s: string): boolean {
	const m = /^(?:18|19|20)?\d{2}(\d{2})(\d{2})\d{4}$/.exec(s.normalize('NFKC').replace(new RegExp(GAP, 'gu'), ''));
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
		return { error: 'Det här är inget organisationsnummer. En enskild firma har ett personnummer och kan inte läggas till.' };
	if (!tenDigits) return { error: 'Skriv organisationsnumret med tio siffror, med eller utan bindestreck.' };
	return checkDigitOk(orgNo) ? { orgNo } : { error: 'Numret stämmer inte: någon siffra är fel.' };
}

/** 0099000010 → 009900-0010. */
export const showOrgNo = (orgNo: string) => `${orgNo.slice(0, 6)}-${orgNo.slice(6)}`;

const alone = (digits: string) => new RegExp(String.raw`(?<!\d)${[...digits].join(GAP)}(?!\d)`, 'gu');
const YEAR = String.raw`(?:19|20)\d\d`;
const [MONTH, DAY, CLOCK] = [String.raw`(?:0?[1-9]|1[0-2])`, String.raw`(?:0?[1-9]|[12]\d|3[01])`, String.raw`(?:[01]?\d|2[0-3])[.:][0-5]\d`];
const SEP = String.raw`[./ \p{Pd}\u2212]{1,2}`;
const DAY_FIRST = `${DAY}${SEP}${MONTH}${SEP}${YEAR}`;
const DATE = `(?:${YEAR}${SEP}${MONTH}${SEP}${DAY}|${DAY_FIRST})`;
const MONTH_NAME = String.raw`(?:jan|feb|mar|apr|maj|jun|jul|aug|sep|okt|nov|dec)\p{L}*`;
const BIRTH_DATE_AND_FOUR = new RegExp(String.raw`(?<!\d)(?:${DATE}|${DAY}${GAP}${MONTH_NAME}${GAP}${YEAR})${GAP}(?!${DATE})\d{4}(?!\d)`, 'iu');
/** Dates that can't be the start of a personnummer: day first, or two in a row, with no four digits after them. */
const WHOLE_DATES = new RegExp(String.raw`(?<!\d${GAP})(?:${DAY_FIRST}|${DATE}${GAP}${DATE})(?!\d|${GAP}\d{4}(?!\d))`, 'gu');
const TIME_WITH_COLON = String.raw`(?:[01]?\d|2[0-3])(?::[0-5]\d){1,2}(?![.:]?\d)`;
const DATE_AND_TIMES = new RegExp(
	String.raw`(?<!\d${GAP})${DATE},? {1,2}${TIME_WITH_COLON}(?: ?\p{Pd} ?(?:${DATE},? {1,2})?${TIME_WITH_COLON})?(?!(?:${GAP}\d){4})`,
	'gu'
);
/** Digits that say what they are: a date, a time, an amount in kronor and a year. */
const HARMLESS = new RegExp(String.raw`(?<!\d)(?:${DATE}(?!\d)|(?<!\d[.:])${CLOCK}(?![.:]?\d)|\d{1,3}(?: \d{3})+ ?kr(?!\p{L})|${YEAR}(?!\d))`, 'gu');
const LONG_NUMBER = new RegExp(String.raw`\d(?:${GAP}\d){5,}`, 'u');

/** Whether some of the numbers that stand together in the text look like a personnummer when they are put together. */
function holdsPersonnummer(t: string): boolean {
	const together = t.match(new RegExp(String.raw`\d+(?:${GAP}\d+)*`, 'gu')) ?? [];
	return together.some((s) => {
		const numbers = s.match(/\d+/g)!;
		return numbers.some((_, i) => {
			let digits = '';
			for (let j = i; j < numbers.length && digits.length < 12; j++) {
				digits += numbers[j];
				if (looksLikePersonnummer(digits)) return true;
			}
			return false;
		});
	});
}

/**
 * What free text that is kept, such as a reason in the audit log, holds of what mustn't be there, or null: one of the
 * member numbers known to have to do with it, something like a personnummer, or six digits or more that could be another
 * member number. The organisation's own number, or numbers, and what is HARMLESS don't count. Where it
 * can't be told, the text is refused.
 *
 * It doesn't find a number with words between its digits ("300 och 0001"), another person's member number of fewer
 * than six digits, or one that is written as if some of it were a date, a time, an amount or a year.
 */
export function numberInText(text: string, known: { memberNos: readonly string[]; orgNo: string | readonly string[] }): string | null {
	const t = withoutInvisible(withoutInvisible(text).normalize('NFKC'));
	if (/(?!\d)\p{Nd}/u.test(t)) return 'siffror med andra skrifttecken än 0–9';
	const memberNos = known.memberNos.map((no) => no.normalize('NFKC').replace(/\D/g, ''));
	if (memberNos.some((no) => no.length >= 3 && no.length <= 12 && alone(no).test(t))) return 'ett medlemsnummer';
	const orgNos = [known.orgNo].flat().map(enteredOrgNo);
	const rest = orgNos.reduce((left, org) => ('orgNo' in org ? left.replace(alone(org.orgNo), ' ') : left), t);
	if (BIRTH_DATE_AND_FOUR.test(rest) || holdsPersonnummer(rest.replace(DATE_AND_TIMES, ' x ').replace(WHOLE_DATES, ' x ')))
		return 'något som ser ut som ett personnummer (skriv klockslag med kolon)';
	return LONG_NUMBER.test(rest.replace(DATE_AND_TIMES, ' ').replace(HARMLESS, ' ')) ? 'sex siffror eller fler i rad' : null;
}
