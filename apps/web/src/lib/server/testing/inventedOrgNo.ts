import { randomInt } from 'node:crypto';

/** A new organisation number (ten digits) with a correct check digit. It starts with 4, which no real one does. */
export function inventedOrgNo(): string {
	const nine = `4${randomInt(10)}${randomInt(2, 10)}${String(randomInt(1e6)).padStart(6, '0')}`;
	// Every other digit, from the first, is doubled and its digits added.
	const sum = [...nine].reduce((n, c, i) => n + (i % 2 ? Number(c) : [0, 2, 4, 6, 8, 1, 3, 5, 7, 9][Number(c)]), 0);
	return `${nine}${(10 - (sum % 10)) % 10}`;
}
