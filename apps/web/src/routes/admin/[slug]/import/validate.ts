import type { ColumnGuess, ImportRow, TargetField } from '@scouttavling/domain';
import * as v from 'valibot';
import { fullName, memberNamed, sameName } from '#lib/patrolLeader.ts';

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
	// Left out = the file has no such column: an update then keeps what the patrol has.
	troop: v.optional(text(120)),
	contactName: v.optional(text(120)),
	// Phones are checked by shape instead (10 digits look like a short personnummer).
	contactPhone: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(40), v.regex(/^[\d +()-]*$/, 'Ogiltigt telefonnummer'))),
	contactEmail: v.optional(v.union([v.literal(''), v.pipe(v.string(), v.trim(), v.maxLength(160), v.email())])),
	contactMemberNo: v.optional(v.pipe(v.string(), v.regex(/^\d{0,10}$/, 'Ogiltigt medlemsnummer'))),
	members: v.optional(v.pipe(v.array(ImportMemberSchema), v.maxLength(30))),
	leaderName: v.optional(v.pipe(text(120), noDigits)),
	paid: v.nullable(v.boolean())
});

export const ImportPayloadSchema = v.strictObject({
	rows: v.pipe(v.array(ImportRowSchema), v.minLength(1, 'Inga patruller att importera'), v.maxLength(2000, 'För många rader')),
	/** Unknown class names the organiser chose to create ("Skapa klassen"). */
	createTracks: v.pipe(v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80))), v.maxLength(50))
});

export type ImportPayload = v.InferOutput<typeof ImportPayloadSchema>;
export type ImportPayloadRow = v.InferOutput<typeof ImportRowSchema>;

const PHONE_OK = /^[\d +()-]*$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The fields the file has a column for, as mapped by the organiser. */
export const fieldsInFile = (columns: ColumnGuess[]): Set<TargetField> => new Set(columns.filter((c) => !c.sensitive).map((c) => c.field));

/**
 * One reviewed row as the browser sends it: allow-listed fields only. Fields the file has no column
 * for are left out, so that importing again doesn't erase them.
 */
export function payloadRow(r: ImportRow, inFile: ReadonlySet<TargetField>): v.InferInput<typeof ImportRowSchema> {
	const ifInFile = <T>(field: TargetField, value: T) => (inFile.has(field) ? value : undefined);
	return {
		patrolName: r.patrolName.trim(),
		trackText: r.trackText.trim(),
		troop: ifInFile('troop', r.troop.trim()),
		contactName: ifInFile('contactName', r.contactName.trim()),
		contactPhone: ifInFile('contactPhone', PHONE_OK.test(r.contactPhone) ? r.contactPhone : ''),
		contactEmail: ifInFile('contactEmail', EMAIL_OK.test(r.contactEmail) ? r.contactEmail : ''),
		contactMemberNo: ifInFile('contactMemberNo', r.contactMemberNo.slice(0, 10)),
		members: ifInFile(
			'members',
			r.members.map((m) => ({ firstName: m.firstName, lastName: m.lastName, troopText: m.troopText }))
		),
		leaderName: ifInFile('leaderName', r.leaderName),
		paid: r.paid
	};
}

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
	const res = v.safeParse(ImportPayloadSchema, json);
	if (!res.success) {
		const issue = res.issues[0];
		const path = v.getDotPath(issue);
		return { ok: false, message: path ? `${issue.message} (${path})` : issue.message };
	}
	return { ok: true, payload: res.output };
}

const norm = (s: string) => s.trim().toLowerCase();

/**
 * Idempotent matching of a file row to a patrol that already exists (re-import):
 * 1. the contact's member number + patrol name, 2. patrol name + kår, 3. the name alone, but only
 * when exactly one patrol has it and the kår does not contradict. Two "Vargarna" from different
 * kårer are two patrols. Returns the existing patrol or null for a new patrol.
 */
export function matchExisting<E extends { id: string; name: string; troop: string; contactMemberNo: string | null }>(
	row: Pick<ImportPayloadRow, 'patrolName' | 'contactMemberNo' | 'troop'>,
	existing: E[]
): E | null {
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
 * The whole import's matches, in file order, each existing patrol used at most once: exactly what
 * the commit does, so the preview's "Ny" / "Uppdateras" can never disagree with the result.
 */
export function matchAll<E extends { id: string; name: string; troop: string; contactMemberNo: string | null }>(
	rows: Pick<ImportPayloadRow, 'patrolName' | 'contactMemberNo' | 'troop'>[],
	existing: readonly E[]
): (E | null)[] {
	const left = [...existing];
	return rows.map((r) => {
		const hit = matchExisting(r, left);
		if (hit) left.splice(left.indexOf(hit), 1);
		return hit;
	});
}

type Name = { firstName: string; lastName: string };
export interface LeaderAfter {
	/** Null: the patrol will have no patrol leader. */
	name: string | null;
	from?: 'file' | 'kept';
	/** What the file says, when no member (or more than one) is called that. */
	unmatched?: string;
	/** The one who leads today, when the file's members don't have them. */
	gone?: string;
}

/** For the review step: who leads the patrol after the import. The same outcome as saving it (`leaderName` in patrols.ts). */
export function leaderAfter(
	row: { leaderName?: string; members?: readonly Name[] },
	existing: { members: readonly Name[]; leaderName: string | null } | null
): LeaderAfter {
	const members = row.members ?? existing?.members ?? [];
	const named = memberNamed(row.leaderName ?? '', members);
	if (named) return { name: fullName(named), from: 'file' };
	const unmatched = row.leaderName ? { unmatched: row.leaderName } : {};
	const now = existing?.leaderName;
	if (!now) return { name: null, ...unmatched };
	return members.some((m) => sameName(fullName(m), now)) ? { name: now, from: 'kept', ...unmatched } : { name: null, gone: now, ...unmatched };
}
