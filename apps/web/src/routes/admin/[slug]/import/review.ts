/** The import's review step in the browser: what is sent for a reviewed row, and what will come of it. Pure, no DB. */
import type { ColumnGuess, ImportRow, TargetField } from '@scouttavling/domain';
import { fullName, memberNamed, sameName } from '#lib/patrolLeader.ts';
import type { ImportRowInput } from './validate.ts';

const PHONE_OK = /^[\d +()-]*$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The fields the file has a column for, as mapped by the organiser. */
export const fieldsInFile = (columns: ColumnGuess[]): Set<TargetField> => new Set(columns.filter((c) => !c.sensitive).map((c) => c.field));

/**
 * One reviewed row as the browser sends it: allow-listed fields only. Fields the file has no column
 * for are left out, so that importing again doesn't erase them.
 */
export function payloadRow(r: ImportRow, inFile: ReadonlySet<TargetField>): ImportRowInput {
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
