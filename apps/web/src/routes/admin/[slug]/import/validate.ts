import * as v from 'valibot';

/**
 * Server-side gate for the import commit. The browser parses the file and
 * sends only allow-listed fields; strict objects reject any other key, and a
 * personnummer-looking value anywhere in free text rejects the whole payload.
 * Pure (no DB) so it can be unit-tested.
 */

const PNR = /(?<!\d)(?:\d{2})?\d{6}[-+]?\d{4}(?!\d)/;
const noPnr = v.check<string, string>((s) => !PNR.test(s.replace(/\s/g, '')), 'Personnummer får inte importeras');

const text = (max: number) => v.pipe(v.string(), v.trim(), v.maxLength(max), noPnr);

// Names and kår never contain digits: a digit here is a birth date, an age or a personnummer.
const noDigits = v.check<string, string>((s) => !/\d/.test(s), 'Födelsedata får inte importeras');
export const ImportMemberSchema = v.strictObject({
	firstName: v.pipe(text(80), noDigits),
	lastName: v.pipe(text(80), noDigits),
	troopText: v.pipe(text(120), noDigits)
});

export const ImportRowSchema = v.strictObject({
	patrolName: v.pipe(text(80), v.minLength(1, 'Patrullnamn saknas')),
	trackText: text(80),
	// Left out = the file has no such column (or, for members, none in this row): an update then keeps what the patrol has.
	troop: v.optional(text(120)),
	contactName: v.optional(text(120)),
	// Phones are checked by shape instead (10 digits look like a short personnummer).
	contactPhone: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(40), v.regex(/^[\d +()-]*$/, 'Ogiltigt telefonnummer'))),
	contactEmail: v.optional(v.union([v.literal(''), v.pipe(v.string(), v.trim(), v.maxLength(160), v.email())])),
	contactMemberNo: v.optional(v.pipe(v.string(), v.regex(/^\d{0,10}$/, 'Ogiltigt medlemsnummer'))),
	members: v.optional(v.pipe(v.array(ImportMemberSchema), v.maxLength(30))),
	leaderName: v.optional(v.pipe(text(120), noDigits)),
	paid: v.nullable(v.boolean()),
	/** What the review step said would happen to the row, and with which patrol (null for a new one). */
	action: v.picklist(['create', 'update', 'restore', 'skip']),
	patrolId: v.nullable(v.pipe(v.string(), v.uuid()))
});

export const ImportPayloadSchema = v.strictObject({
	rows: v.pipe(v.array(ImportRowSchema), v.minLength(1, 'Inga patruller att importera'), v.maxLength(2000, 'För många rader')),
	/** Unknown class names the organiser chose to create ("Skapa klassen"). */
	createTracks: v.pipe(v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80))), v.maxLength(50))
});

export type ImportPayload = v.InferOutput<typeof ImportPayloadSchema>;
export type ImportPayloadRow = v.InferOutput<typeof ImportRowSchema>;
/** A row as the browser sends it. */
export type ImportRowInput = v.InferInput<typeof ImportRowSchema>;
export type RowDecision = Pick<ImportPayloadRow, 'action' | 'patrolId'>;

/** A page opened before rows had an action: it can't have asked about removed patrols, so nothing is guessed. */
const OLD_PAGE = 'Sidan öppnades före en uppdatering. Ladda om den och välj filen igen. Ingenting har importerats.';
const fromOldPage = (json: unknown) => {
	const rows = (json as { rows?: unknown } | null)?.rows;
	return Array.isArray(rows) && rows.some((r) => r && typeof r === 'object' && !('action' in r));
};

export type ParseResult = { ok: true; payload: ImportPayload } | { ok: false; message: string };

export function parseImportPayload(raw: unknown): ParseResult {
	let json: unknown = raw;
	if (typeof raw === 'string') {
		if (raw.length > 2_000_000) return { ok: false, message: 'För stor import' };
		try {
			json = JSON.parse(raw);
		} catch {
			return { ok: false, message: 'Ogiltig data' };
		}
	}
	if (fromOldPage(json)) return { ok: false, message: OLD_PAGE };
	const res = v.safeParse(ImportPayloadSchema, json);
	if (!res.success) {
		const issue = res.issues[0];
		const path = v.getDotPath(issue);
		return { ok: false, message: path ? `${issue.message} (${path})` : issue.message };
	}
	return { ok: true, payload: res.output };
}

const norm = (s: string) => s.trim().toLowerCase();

type Matchable = { id: string; name: string; troop: string; contactMemberNo: string | null };
type MatchFields = Pick<ImportPayloadRow, 'patrolName' | 'contactMemberNo' | 'troop'>;

/**
 * Idempotent matching of a file row to a patrol that already exists (re-import):
 * 1. the contact's member number + patrol name, 2. patrol name + kår, 3. the name alone, but only
 * when exactly one patrol has it and the kår does not contradict. Two "Vargarna" from different
 * kårer are two patrols. Returns the existing patrol or null for a new patrol.
 */
export function matchExisting<E extends Matchable>(row: MatchFields, existing: E[]): E | null {
	const name = norm(row.patrolName);
	const same = existing.filter((e) => norm(e.name) === name);
	if (row.contactMemberNo) {
		const both = same.find((e) => e.contactMemberNo === row.contactMemberNo);
		if (both) return both;
	}
	const troop = norm(row.troop ?? '');
	const withTroop = same.filter((e) => norm(e.troop) === troop);
	if (withTroop.length === 1) return withTroop[0];
	if (same.length === 1 && (!troop || !norm(same[0].troop))) return same[0];
	return null;
}

/**
 * The removed patrol a row matches, by the same rules. Several can fit, such as two duplicates that were
 * both removed: then the first in the list, as a person decides about it anyway.
 */
function matchRemoved<R extends Matchable>(row: MatchFields, removed: readonly R[]): R | null {
	const same = removed.filter((e) => norm(e.name) === norm(row.patrolName));
	const troop = norm(row.troop ?? '');
	return (
		same.find((e) => row.contactMemberNo && e.contactMemberNo === row.contactMemberNo) ??
		same.find((e) => norm(e.troop) === troop) ??
		same.find((e) => !troop || !norm(e.troop)) ??
		null
	);
}

/** The patrol a row is about. At most one of the two: a present patrol wins over a removed one. */
export interface RowMatch<E, R> {
	present: E | null;
	removed: R | null;
}

/**
 * The whole import's matches, in file order, each patrol used at most once: exactly what the commit
 * does, so the preview's "Ny" / "Uppdateras" can never disagree with the result.
 * `removed`: latest removed first, in the browser as on the server.
 */
export function matchRows<E extends Matchable, R extends Matchable>(
	rows: readonly MatchFields[],
	existing: readonly E[],
	removed: readonly R[]
): RowMatch<E, R>[] {
	const left = [...existing];
	const leftRemoved = [...removed];
	return rows.map((r) => {
		const present = matchExisting(r, left);
		if (present) left.splice(left.indexOf(present), 1);
		const gone = present ? null : matchRemoved(r, leftRemoved);
		if (gone) leftRemoved.splice(leftRemoved.indexOf(gone), 1);
		return { present, removed: gone };
	});
}

/** Whether what the review step said about a row can still be done, now that `match` is what it matches. */
export function stillAsReviewed(row: RowDecision, match: RowMatch<{ id: string }, { id: string }>): boolean {
	const same = row.patrolId === (match.present ?? match.removed)?.id;
	if (match.removed) return same && (row.action === 'restore' || row.action === 'skip');
	// New in the review but here now: the same file was sent twice, and must not make the patrol twice.
	if (match.present) return row.action === 'create' || (same && row.action === 'update');
	return row.action === 'create';
}
