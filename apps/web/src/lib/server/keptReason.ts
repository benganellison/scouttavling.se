/** A site admin's reason where it is easy to write somebody's number: what the audit log must never hold is refused. */
import * as v from 'valibot';
import { numberInText } from '#lib/identityNumbers.ts';
import { reasonError } from './audit.ts';
import { checkField } from './forms.ts';

/** A NUL: PostgreSQL can't store it, and would answer with an error. */
export const noNul = v.check<string, string>((s) => !s.includes('\0'), 'Texten innehåller ett tecken som inte går att spara.');

const withoutInvisible = (s: string) => s.replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, '');
const lengthError = (s: string) => reasonError(s) ?? reasonError(withoutInvisible(s));

/** The field alone. What numbers it holds is `numberInReason`, which needs to know whose they could be. */
export const reasonField = v.pipe(
	v.optional(v.string(), ''),
	v.trim(),
	v.check(
		(s) => !lengthError(s),
		(issue) => lengthError(issue.input)!
	),
	noNul
);

interface KnownNumbers {
	/** Also ones too short to be recognised by themselves. */
	memberNos: readonly string[];
	/** Of the organisation that it is about: allowed. */
	orgNo?: string;
}

/** What to say when the reason holds a number that mustn't be stored, or null. */
export function numberInReason(text: string, { memberNos, orgNo = '' }: KnownNumbers): string | null {
	const found = numberInText(text, { memberNos, orgNo });
	return found ? `Anledningen innehåller ${found}. Ta bort det, för anledningen sparas för alltid.` : null;
}

export const wrongReason = (text: string, known: KnownNumbers): string | null => checkField(reasonField, text) ?? numberInReason(text, known);
