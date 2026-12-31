/** The import's review step in the browser: what is sent for a reviewed row, and what will come of it. Pure, no DB. */
import type { ColumnGuess, ImportRow, TargetField } from '@scouttavling/domain';
import { fullName, matchMembers, memberNamed, sameName } from '#lib/patrolLeader.ts';
import type { ImportRowInput, RowMatch } from './validate.ts';

/** What the file says about a patrol. */
export type FileRow = Omit<ImportRowInput, 'action' | 'patrolId'>;

const PHONE_OK = /^[\d +()-]*$/;
const EMAIL_OK = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** The fields the file has a column for, as mapped by the organiser. */
export const fieldsInFile = (columns: ColumnGuess[]): Set<TargetField> => new Set(columns.filter((c) => !c.sensitive).map((c) => c.field));

/**
 * One reviewed row as the browser sends it: allow-listed fields only. Fields the file has no column
 * for are left out, so that importing again doesn't erase them, and so are the members of a row without any.
 */
export function payloadRow(r: ImportRow, inFile: ReadonlySet<TargetField>): FileRow {
	const ifInFile = <T>(field: TargetField, value: T) => (inFile.has(field) ? value : undefined);
	return {
		patrolName: r.patrolName.trim(),
		trackText: r.trackText.trim(),
		troop: ifInFile('troop', r.troop.trim()),
		contactName: ifInFile('contactName', r.contactName.trim()),
		contactPhone: ifInFile('contactPhone', PHONE_OK.test(r.contactPhone) ? r.contactPhone : ''),
		contactEmail: ifInFile('contactEmail', EMAIL_OK.test(r.contactEmail) ? r.contactEmail : ''),
		contactMemberNo: ifInFile('contactMemberNo', r.contactMemberNo.slice(0, 10)),
		members: r.members.length
			? ifInFile(
					'members',
					r.members.map((m) => ({ firstName: m.firstName, lastName: m.lastName, troopText: m.troopText }))
				)
			: undefined,
		leaderName: ifInFile('leaderName', r.leaderName),
		paid: r.paid
	};
}

export type RemovedChoice = 'restore' | 'skip';

/**
 * The row together with what the review step says will happen to it. Null while it matches a removed patrol
 * and nobody has chosen. Of a skipped row only what finds the patrol again is sent.
 */
export function decidedRow(row: FileRow, match: RowMatch<{ id: string }, { id: string }>, choice: RemovedChoice | undefined): ImportRowInput | null {
	if (match.present) return { ...row, action: 'update', patrolId: match.present.id };
	if (!match.removed) return { ...row, action: 'create', patrolId: null };
	if (!choice) return null;
	const patrolId = match.removed.id;
	if (choice === 'restore') return { ...row, action: 'restore', patrolId };
	const { patrolName, troop, contactMemberNo } = row;
	return { patrolName, troop, contactMemberNo, trackText: '', paid: null, action: 'skip', patrolId };
}

/**
 * How many patrols take a spot after the import, when that is more than the limit and a restored one is
 * among them. Otherwise null.
 */
export function overLimit(spots: { max: number | null; taken: number }, created: number, restored: readonly { takesSpot: boolean }[]): number | null {
	const back = restored.filter((p) => p.takesSpot).length;
	const total = spots.taken + created + back;
	return back && spots.max !== null && total > spots.max ? total : null;
}

type Member = { firstName: string; lastName: string; troopText: string };
export interface LeaderAfter {
	/** Null: the patrol will have no patrol leader. */
	name: string | null;
	from?: 'file' | 'kept';
	/** What the file says, when no member (or more than one) is called that. */
	unmatched?: string;
	/** The one who leads today, when the file's members don't have them. */
	gone?: string;
	/** Only when the contact is the patrol leader today: the contact's name afterwards. */
	contactName?: string | null;
}

/** For the review step: who leads the patrol after the import, by the same rules as saving it (`saveMembers` in patrols.ts). */
export function leaderAfter(
	row: { leaderName?: string; members?: readonly Member[]; contactName?: string },
	existing: { members: readonly (Member & { isLeader: boolean })[]; contactIsLeader: boolean } | null
): LeaderAfter {
	const stored = existing?.members ?? [];
	const members = row.members ? matchMembers(row.members, stored).map(({ old, ...name }) => ({ ...name, isLeader: old?.isLeader ?? false })) : stored;
	const named = memberNamed(row.leaderName ?? '', members);
	const next = named ?? members.find((m) => m.isLeader);
	const before = stored.find((m) => m.isLeader);
	const name = next ? fullName(next) : null;
	const res: LeaderAfter = { name };
	if (next) res.from = named ? 'file' : 'kept';
	else if (before) res.gone = fullName(before);
	if (row.leaderName && !named) res.unmatched = row.leaderName;
	if (existing?.contactIsLeader) res.contactName = row.contactName && !(name && sameName(row.contactName, name)) ? row.contactName : name;
	return res;
}
