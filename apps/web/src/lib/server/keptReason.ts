/**
 * A site admin's reason is kept in the audit log for ever. `keptReason` is the only way to get one that can be stored: it
 * refuses what the log must never hold (docs/architecture/04-security-and-operations.md §10.3).
 */
import * as v from 'valibot';
import { numberInText } from '#lib/identityNumbers.ts';
import { MAX_REASON, MIN_REASON, isTooLong, isTooShort } from '#lib/reasonLength.ts';
import { checkField } from './forms.ts';

declare const checked: unique symbol;
export type KeptReason = string & { readonly [checked]: true };

/** A NUL: PostgreSQL can't store it, and would answer with an error. */
export const noNul = v.check<string, string>((s) => !s.includes('\0'), 'Texten innehåller ett tecken som inte går att spara.');

const reasonField = v.pipe(
	v.string(),
	v.check((s) => !isTooShort(s), `Skriv en anledning (minst ${MIN_REASON} tecken).`),
	v.check((s) => !isTooLong(s), `Anledningen får vara högst ${MAX_REASON} tecken.`),
	noNul
);

interface KnownNumbers {
	memberNos: readonly string[];
	orgNo?: string | readonly string[];
}

/**
 * `typed` is what the form sent: a missing field or a file counts as empty. `memberNos` are those that have to do with it,
 * also one typed beside it that its own field refuses. `orgNo` is what the reason may hold, one number or several.
 */
export function keptReason(typed: unknown, { memberNos, orgNo = '' }: KnownNumbers): { reason: KeptReason } | { error: string } {
	const text = typeof typed === 'string' ? typed.trim() : '';
	const wrong = checkField(reasonField, text);
	if (wrong) return { error: wrong };
	const found = numberInText(text, { memberNos, orgNo });
	if (found) return { error: `Anledningen innehåller ${found}. Ta bort det, för anledningen sparas för alltid.` };
	return { reason: text as KeptReason };
}
