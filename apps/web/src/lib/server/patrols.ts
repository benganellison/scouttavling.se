/**
 * The one way to save a patrol with its contact and members: registration, the organiser's form,
 * import and the manage link each validate their own input and then come here. This module owns the
 * patrol number, the date paid, the members (who keep their row, and their kår, while they remain),
 * who of them is patrol leader, and the change notice to phones. Status changes go through setPatrolStatus.
 * It is also the only way to remove, restore and permanently delete a patrol or a member.
 *
 * A key that is absent means "not mentioned": an update leaves the value alone, a new patrol gets the
 * default. `''`, `null` and `[]` mean "empty" and are saved as such. One exception: the contact's member
 * number goes with the contact, so a save that brings in another one without mentioning a number clears it.
 *
 * A removed patrol can't be saved: for createPatrol, updatePatrol and savePatrols it does not exist, except
 * that its number is taken. The same goes for the number of a permanently deleted one.
 *
 * Lock order: the competition, then the patrol, then change_seq in recordChange (see scores.ts). Creating,
 * restoring and permanent deletion lock the competition, one at a time. Removing only holds it against
 * "Ta bort personuppgifter" (`holdCompetition`), and so does an edit: whoever comes after it saves nothing.
 */
import { randomUUID } from 'node:crypto';
import { error } from '@sveltejs/kit';
import { takesSpot, type PatrolStatusValue } from '@scouttavling/domain';
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, or, sql } from 'drizzle-orm';
import { fullName, matchMembers, memberNamed, sameName } from '../patrolLeader.ts';
import { MAX_MEMBERS } from '../registration/rules.ts';
import { writeAudit, type Actor } from './audit.ts';
import { db, schema, type CompRow, type Queryable, type Tx } from './db/index.ts';
import { recordChange } from './changes.ts';
import { patrolColumns } from './contact.ts';
import { patrolsWhere, setPatrolStatus } from './patrolStatus.ts';
import { lockPatrol } from './scores.ts';

export interface MemberValues {
	/** The member this was when it was read, so that a new name is not a new member. Only the patrol's own members count. */
	id?: string;
	firstName: string;
	lastName: string;
	troopText?: string;
	/** Patrol leader. When no member mentions it, the one who leads already still does, if they remain. */
	isLeader?: boolean;
}

/** What a way in can say about a patrol. Contact fields: `''` is empty. */
export interface PatrolValues {
	number?: number;
	name?: string;
	troop?: string;
	/** null = no class. */
	trackId?: string | null;
	/** For a contact who is the patrol leader: another name means another person, unless `contactIsLeader` says otherwise. */
	contactName?: string;
	/** The contact is the patrol leader, whoever that is: `contactName` is then not stored. */
	contactIsLeader?: boolean;
	contactPhone?: string;
	contactEmail?: string;
	/** Not mentioned, it is kept only while the contact is the same person (`sameContact`). */
	contactMemberNo?: string;
	paid?: boolean;
	status?: PatrolStatusValue;
	members?: MemberValues[];
	/** The patrol leader by name, among the members as they are after the save. No match changes nothing. */
	leaderName?: string;
}

/** The private links registration makes together with the patrol (hashes only, see registration.ts). */
type PatrolLinks = Pick<typeof schema.patrolWithRemoved.$inferInsert, 'manageTokenHash' | 'followTokenHash' | 'followTokenEnc'>;
export type NewPatrol = PatrolValues & { name: string; links?: PatrolLinks };

/** Another patrol in the competition already has the number. */
export class PatrolNumberTaken extends Error {
	constructor(readonly number: number) {
		super(`Patrol number ${number} is taken`);
	}
}

/** A patrol to save is gone, or removed. */
export class PatrolGone extends Error {
	constructor(readonly id: string) {
		super(`Patrol ${id} is gone`);
	}
}

/** Who saves or removes, and which way in. Kept on the members a save removes, and on a patrol that is removed. */
export interface SavedBy {
	via: NonNullable<typeof schema.patrolWithRemoved.$inferSelect.removedVia>;
	/** Null for the manage link and registration: a contact has no account. */
	userId: string | null;
}
/** For the organisers' own pages. */
export const byOrganiser = (userId: string | null): SavedBy => ({ via: 'organiser', userId });
const removedNow = (by: SavedBy) => ({ removedAt: new Date(), removedBy: by.userId, removedVia: by.via });
/** In the audit log, which is also what an old page is checked against (`withoutDeleted`). */
const DELETE_MEMBER = 'patrol.delete_member_permanently';
const NOT_REMOVED = { removedAt: null, removedBy: null, removedVia: null };

/** The number the next new patrol gets: after every one that is or has been in use, also by withdrawn, removed and permanently deleted patrols. */
export async function nextPatrolNumber(competitionId: string, q: Queryable = db): Promise<number> {
	const [row] = await q
		.select({
			n: sql<
				number | null
			>`greatest(max(${schema.patrolWithRemoved.number}), (select max(r.number) from ${schema.retiredPatrolNumber} r where r.competition_id = ${competitionId}))`
		})
		.from(schema.patrolWithRemoved)
		.where(eq(schema.patrolWithRemoved.competitionId, competitionId));
	return row?.n ? row.n + 1 : 101;
}

async function isRetired(tx: Tx, competitionId: string, number: number): Promise<boolean> {
	const r = schema.retiredPatrolNumber;
	const rows = await tx
		.select({ number: r.number })
		.from(r)
		.where(and(eq(r.competitionId, competitionId), eq(r.number, number)));
	return rows.length > 0;
}

/** Patrols that take a spot. */
export async function spotCount(competitionId: string, q: Pick<Queryable, 'select'> = db): Promise<number> {
	const [r] = await q
		.select({ n: sql<number>`count(*)::int` })
		.from(schema.patrol)
		.where(and(eq(schema.patrol.competitionId, competitionId), patrolsWhere(takesSpot)));
	return r?.n ?? 0;
}

/**
 * Take this before deciding what to create (is there a spot left? is the patrol new?): one at a time
 * per competition. "No key update", because "update" would also stop phones from saving scores.
 */
export async function lockForNewPatrols(tx: Tx, competitionId: string): Promise<CompRow> {
	const [comp] = await tx.select().from(schema.competition).where(eq(schema.competition.id, competitionId)).for('no key update');
	return comp;
}

/** The request passed this check when it came in (requireCompetition), but may have waited for "Ta bort personuppgifter". */
function refuseIfArchived(comp: Pick<CompRow, 'anonymisedAt'> | undefined) {
	if (comp?.anonymisedAt) error(409, 'Tävlingen är arkiverad och kan inte ändras');
}

/** Before saving a patrol, and before its lock. Nothing personal can be saved after "Ta bort personuppgifter". */
export async function holdForSaving(tx: Tx, competitionId: string): Promise<void> {
	refuseIfArchived(await heldCompetition(tx, competitionId));
}

/** Creates a patrol and tells phones. Without a number it gets the next one; a typed one can throw PatrolNumberTaken. */
export async function createPatrol(tx: Tx, competitionId: string, values: NewPatrol, by: SavedBy) {
	refuseIfArchived(await lockForNewPatrols(tx, competitionId));
	const patrol = await insertPatrol(tx, competitionId, values, by);
	await recordChange(tx, competitionId, 'patrol', patrol.id);
	return patrol;
}

/** Changes what `values` mentions and tells phones. False when the competition has no such patrol (any more), or it is removed. */
export async function updatePatrol(tx: Tx, competitionId: string, id: string, values: PatrolValues, by: SavedBy): Promise<boolean> {
	await holdForSaving(tx, competitionId);
	await lockPatrol(tx, id);
	if (!(await changePatrol(tx, competitionId, id, values, by))) return false;
	await recordChange(tx, competitionId, 'patrol', id);
	return true;
}

/**
 * Gives a patrol its start station (distribution) and tells phones. A patrol whose station is locked keeps it,
 * and so does one that was removed since the list was read.
 */
export async function setStartStation(tx: Tx, competitionId: string, id: string, stationId: string | null): Promise<void> {
	const p = schema.patrolWithRemoved;
	await tx
		.update(p)
		.set({ startStationId: stationId })
		.where(and(eq(p.id, id), eq(p.competitionId, competitionId), eq(p.startLocked, false), isNull(p.removedAt)));
	await recordChange(tx, competitionId, 'patrol', id);
}

/** `restore`: the patrol is removed, and comes back with this save. */
export type PatrolSave = { id: null; values: NewPatrol } | { id: string; restore?: boolean; values: PatrolValues };

/**
 * Many patrols as one change (import): phones reload the list once. Returns the patrols' ids in the same order,
 * and how many members the save removed; throws PatrolGone when a patrol to update is gone or removed.
 */
export async function savePatrols(tx: Tx, competitionId: string, saves: PatrolSave[], by: SavedBy): Promise<{ ids: string[]; membersRemoved: number }> {
	if (saves.some((s) => s.id === null || s.restore)) refuseIfArchived(await lockForNewPatrols(tx, competitionId));
	else await holdForSaving(tx, competitionId);
	// All patrols up front and always in the same order, or two saves (or a phone) could wait for each other.
	const known = saves.flatMap((s) => (s.id === null ? [] : [s.id]));
	if (known.length)
		await tx
			.select({ id: schema.patrolWithRemoved.id })
			.from(schema.patrolWithRemoved)
			.where(inArray(schema.patrolWithRemoved.id, known))
			.orderBy(asc(schema.patrolWithRemoved.id))
			.for('update');
	const back = saves.flatMap((s) => (s.id !== null && s.restore ? [s.id] : []));
	if (back.length)
		await tx
			.update(schema.patrolWithRemoved)
			.set(NOT_REMOVED)
			.where(and(eq(schema.patrolWithRemoved.competitionId, competitionId), inArray(schema.patrolWithRemoved.id, back)));
	const m = schema.member;
	const before = known.length ? await tx.select({ id: m.id }).from(m).where(inArray(m.patrolId, known)) : [];
	const ids: string[] = [];
	for (const s of saves) {
		if (s.id === null) ids.push((await insertPatrol(tx, competitionId, s.values, by)).id);
		else if (await changePatrol(tx, competitionId, s.id, s.values, by)) ids.push(s.id);
		else throw new PatrolGone(s.id);
	}
	const left = new Set(known.length ? (await tx.select({ id: m.id }).from(m).where(inArray(m.patrolId, known))).map((x) => x.id) : []);
	await recordChange(tx, competitionId, 'patrol', null);
	return { ids, membersRemoved: before.filter((x) => !left.has(x.id)).length };
}

async function insertPatrol(tx: Tx, competitionId: string, values: NewPatrol, by: SavedBy) {
	// Nobody can retire a number meanwhile: that takes the competition's lock too.
	if (values.number !== undefined && (await isRetired(tx, competitionId, values.number))) throw new PatrolNumberTaken(values.number);
	const row = { ...columns(values), ...values.links, name: values.name, competitionId, paidAt: values.paid ? new Date() : null };
	let created: { id: string; number: number } | undefined;
	while (!created) {
		// An edit can take the number at this moment (it doesn't wait for us): then try the next one.
		const number = values.number ?? (await nextPatrolNumber(competitionId, tx));
		[created] = await tx
			.insert(schema.patrolWithRemoved)
			.values({ ...row, number })
			.onConflictDoNothing({ target: [schema.patrolWithRemoved.competitionId, schema.patrolWithRemoved.number] })
			.returning({ id: schema.patrolWithRemoved.id, number: schema.patrolWithRemoved.number });
		if (!created && values.number !== undefined) throw new PatrolNumberTaken(number);
	}
	if (values.status && values.status !== 'registered')
		await setPatrolStatus(tx, { competitionId, patrolId: created.id, from: 'registered', to: values.status, userId: by.userId, feed: false });
	await saveMembers(tx, competitionId, created.id, values, by);
	return created;
}

async function changePatrol(tx: Tx, competitionId: string, id: string, values: PatrolValues, by: SavedBy): Promise<boolean> {
	const [cur] = await tx
		.select({
			status: schema.patrol.status,
			contactIsLeader: schema.patrol.contactIsLeader,
			contactName: patrolColumns.contactName,
			leaderId: schema.member.id
		})
		.from(schema.patrol)
		.leftJoin(schema.member, and(eq(schema.member.patrolId, schema.patrol.id), eq(schema.member.isLeader, true)))
		.where(and(eq(schema.patrol.id, id), eq(schema.patrol.competitionId, competitionId)));
	if (!cur) return false;
	const leader = await saveMembers(tx, competitionId, id, values, by);
	if (cur.contactIsLeader && values.contactIsLeader === undefined && values.contactName)
		values = leader && sameName(values.contactName, fullName(leader)) ? { ...values, contactName: undefined } : { ...values, contactIsLeader: false };
	// Left as it is, the number would tie the patrol to the former contact's ScoutID.
	if (values.contactMemberNo === undefined && !sameContact(cur, values, leader)) values = { ...values, contactMemberNo: '' };
	const set = {
		...columns(values),
		// Set the first time "Betald" is ticked (saving again keeps the date), cleared when unticked.
		paidAt: values.paid === undefined ? undefined : values.paid ? sql`coalesce(${schema.patrolWithRemoved.paidAt}, now())` : null
	};
	if (Object.values(set).some((v) => v !== undefined)) {
		try {
			await tx.update(schema.patrolWithRemoved).set(set).where(eq(schema.patrolWithRemoved.id, id));
		} catch (e) {
			const cause = (e as { cause?: { constraint_name?: string } }).cause;
			if (values.number !== undefined && cause?.constraint_name === 'patrol_comp_number') throw new PatrolNumberTaken(values.number);
			throw e;
		}
		// Only now: the update may have waited for the patrol that had the number to be permanently deleted.
		if (values.number !== undefined && (await isRetired(tx, competitionId, values.number))) throw new PatrolNumberTaken(values.number);
	}
	if (values.status && values.status !== cur.status)
		await setPatrolStatus(tx, { competitionId, patrolId: id, from: cur.status, to: values.status, userId: by.userId, feed: false });
	return true;
}

/**
 * Whether the contact after the save (`leader` is the patrol leader then) is who it was before: the same
 * member while the contact is the patrol leader, otherwise the same name. Nobody named before counts as the same.
 */
function sameContact(
	before: { contactIsLeader: boolean; contactName: string | null; leaderId: string | null },
	values: PatrolValues,
	leader: typeof schema.member.$inferSelect | undefined
): boolean {
	if (!before.contactName) return true;
	const isLeader = values.contactIsLeader ?? before.contactIsLeader;
	if (isLeader && before.contactIsLeader) return leader?.id === before.leaderId;
	// A contact who was the patrol leader has no name of their own to fall back on.
	const name = isLeader ? leader && fullName(leader) : (values.contactName ?? (before.contactIsLeader ? '' : before.contactName));
	return sameName(name ?? '', before.contactName);
}

/** Saves the members and who of them leads the patrol, where `values` mentions it. Returns the patrol leader. */
async function saveMembers(tx: Tx, competitionId: string, patrolId: string, values: PatrolValues, by: SavedBy) {
	if (values.members) values = { ...values, members: await withoutDeleted(tx, competitionId, patrolId, values.members) };
	const ids = values.members && (await replaceMembers(tx, patrolId, values.members, by));
	const members = await tx.select().from(schema.member).where(eq(schema.member.patrolId, patrolId));
	const now = members.find((m) => m.isLeader);
	let next = now;
	if (ids && values.members?.some((m) => m.isLeader !== undefined)) {
		const chosen = ids[values.members.findIndex((m) => m.isLeader)];
		next = members.find((m) => m.id === chosen);
	} else if (values.leaderName) next = memberNamed(values.leaderName, members) ?? now;
	if (next?.id !== now?.id) {
		// The old one first: a patrol has one at most.
		if (now) await tx.update(schema.memberWithRemoved).set({ isLeader: false }).where(eq(schema.memberWithRemoved.id, now.id));
		if (next) await tx.update(schema.memberWithRemoved).set({ isLeader: true }).where(eq(schema.memberWithRemoved.id, next.id));
	}
	return next;
}

/**
 * Makes `wanted` the patrol's members, and returns their ids in the same order. A member who remains
 * (`matchMembers`) keeps their row, and their kår when it isn't mentioned. The others are removed, and
 * somebody who was removed before and is wanted again (`wasRemoved`) gets their old row back.
 */
async function replaceMembers(tx: Tx, patrolId: string, wanted: MemberValues[], by: SavedBy): Promise<string[]> {
	const all = await tx.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, patrolId));
	const [stored, removed] = [all.filter((m) => !m.removedAt), all.filter((m) => m.removedAt)];
	const matched = matchMembers(wanted, stored);
	const kept = new Set(matched.map((m) => m.old?.id));
	const gone = stored.filter((m) => !kept.has(m.id)).map((m) => m.id);
	if (gone.length)
		await tx
			.update(schema.memberWithRemoved)
			.set({ ...removedNow(by), isLeader: false })
			.where(inArray(schema.memberWithRemoved.id, gone));
	const added: (typeof schema.memberWithRemoved.$inferInsert)[] = [];
	const ids: string[] = [];
	for (const [i, { old, firstName, lastName }] of matched.entries()) {
		const { troopText } = wanted[i];
		const back = old ? undefined : wasRemoved(wanted[i], removed);
		if (back) {
			removed.splice(removed.indexOf(back), 1);
			ids.push(back.id);
			await tx
				.update(schema.memberWithRemoved)
				.set({ firstName, lastName, troopText, ...NOT_REMOVED })
				.where(eq(schema.memberWithRemoved.id, back.id));
			continue;
		}
		ids.push(old?.id ?? randomUUID());
		if (!old) added.push({ id: ids[i], patrolId, firstName, lastName, troopText });
		else if (old.firstName !== firstName || old.lastName !== lastName || (troopText !== undefined && old.troopText !== troopText))
			await tx.update(schema.memberWithRemoved).set({ firstName, lastName, troopText }).where(eq(schema.memberWithRemoved.id, old.id));
	}
	if (added.length) await tx.insert(schema.memberWithRemoved).values(added);
	return ids;
}

/** Leaves out who has been permanently deleted: a page that was open before still has them, with their id. */
async function withoutDeleted(tx: Tx, competitionId: string, patrolId: string, wanted: MemberValues[]): Promise<MemberValues[]> {
	const ids = wanted.flatMap((m) => m.id || []);
	if (!ids.length) return wanted;
	const known = await tx.select({ id: schema.memberWithRemoved.id }).from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, patrolId));
	const unknown = ids.filter((id) => !known.some((k) => k.id === id));
	if (!unknown.length) return wanted;
	const memberId = sql<string>`${schema.auditLog.details}->>'memberId'`;
	const deleted = await tx
		.select({ id: memberId })
		.from(schema.auditLog)
		.where(and(eq(schema.auditLog.competitionId, competitionId), eq(schema.auditLog.action, DELETE_MEMBER), inArray(memberId, unknown)));
	return wanted.filter((m) => !deleted.some((d) => d.id === m.id));
}

/** The removed member that a new one is: by id, or the only one with the name (and the kår, when it is mentioned). */
function wasRemoved<M extends typeof schema.memberWithRemoved.$inferSelect>(wanted: MemberValues, removed: readonly M[]): M | undefined {
	const byId = removed.find((m) => m.id === wanted.id);
	if (byId) return byId;
	const hits = removed.filter((m) => sameName(fullName(m), fullName(wanted)) && (wanted.troopText === undefined || sameName(m.troopText, wanted.troopText)));
	return hits.length === 1 ? hits[0] : undefined;
}

/** The mentioned values as columns (undefined = left out of the statement). */
function columns(v: PatrolValues) {
	const contact = (s: string | undefined) => (s === undefined ? undefined : s || null);
	return {
		number: v.number,
		name: v.name,
		troop: v.troop,
		trackId: v.trackId,
		contactName: v.contactIsLeader ? null : contact(v.contactName),
		contactIsLeader: v.contactIsLeader,
		contactPhone: contact(v.contactPhone),
		contactEmail: contact(v.contactEmail?.toLowerCase()),
		contactMemberNo: contact(v.contactMemberNo),
		paid: v.paid
	};
}

// ---------- remove, restore, delete permanently ----------

/** Locks the competition until the transaction ends. Null when it is archived: then nothing in it is removed, restored or deleted. */
async function lockCompetition(tx: Tx, competitionId: string): Promise<CompRow | null> {
	const comp = await lockForNewPatrols(tx, competitionId);
	return comp && !comp.anonymisedAt ? comp : null;
}

/** Only keeps "Ta bort personuppgifter" out: it either comes before us, or waits. False when it has been run. */
async function holdCompetition(tx: Tx, competitionId: string): Promise<boolean> {
	const comp = await heldCompetition(tx, competitionId);
	return !!comp && !comp.anonymisedAt;
}
async function heldCompetition(tx: Tx, competitionId: string) {
	const [comp] = await tx
		.select({ anonymisedAt: schema.competition.anonymisedAt })
		.from(schema.competition)
		.where(eq(schema.competition.id, competitionId))
		.for('key share');
	return comp;
}

/** Locks the patrol and reads it, removed or not. */
async function lockedPatrol(tx: Tx, competitionId: string, id: string) {
	const [row] = await tx
		.select()
		.from(schema.patrolWithRemoved)
		.where(and(eq(schema.patrolWithRemoved.id, id), eq(schema.patrolWithRemoved.competitionId, competitionId)))
		.for('update');
	return row;
}

/** Locks the member's patrol, and reads both. `gone` when the competition has no such member. */
async function lockedMember(tx: Tx, competitionId: string, memberId: string) {
	const find = async () => (await tx.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.id, memberId)))[0];
	const found = await find();
	const patrol = found && (await lockedPatrol(tx, competitionId, found.patrolId));
	// Read again under the lock.
	const member = patrol && (await find());
	return member ? { member, patrol } : null;
}

/**
 * Hides the patrol everywhere but keeps all of it, and tells phones. Its members are not marked themselves.
 * `gone`: the competition has no such patrol, or is archived.
 */
export async function removePatrol(tx: Tx, competitionId: string, id: string, by: SavedBy): Promise<'removed' | 'already' | 'gone'> {
	if (!(await holdCompetition(tx, competitionId))) return 'gone';
	const patrol = await lockedPatrol(tx, competitionId, id);
	if (!patrol) return 'gone';
	if (patrol.removedAt) return 'already';
	await tx.update(schema.patrolWithRemoved).set(removedNow(by)).where(eq(schema.patrolWithRemoved.id, id));
	await recordChange(tx, competitionId, 'patrol', id);
	return 'removed';
}

/**
 * Brings a removed patrol back as it was. `overFull`: the competition now has more patrols than its limit.
 * Whoever commits it then calls forgetConflictAcks (alarmAcks.ts), as after `savePatrols` with `restore`.
 */
export async function restorePatrol(tx: Tx, competitionId: string, id: string): Promise<{ result: 'restored' | 'already' | 'gone'; overFull: boolean }> {
	const comp = await lockCompetition(tx, competitionId);
	const patrol = comp && (await lockedPatrol(tx, competitionId, id));
	if (!patrol) return { result: 'gone', overFull: false };
	if (!patrol.removedAt) return { result: 'already', overFull: false };
	await tx.update(schema.patrolWithRemoved).set(NOT_REMOVED).where(eq(schema.patrolWithRemoved.id, id));
	await recordChange(tx, competitionId, 'patrol', id);
	const overFull = comp.maxPatrols !== null && takesSpot(patrol.status) && (await spotCount(competitionId, tx)) > comp.maxPatrols;
	return { result: 'restored', overFull };
}

/**
 * Brings a removed member back, never as patrol leader. `full`: the patrol has as many members as a
 * registration may have. `gone`: also while the patrol itself is removed, which must be restored first.
 */
export async function restoreMember(tx: Tx, competitionId: string, memberId: string): Promise<'restored' | 'already' | 'full' | 'gone'> {
	if (!(await holdCompetition(tx, competitionId))) return 'gone';
	const at = await lockedMember(tx, competitionId, memberId);
	if (!at || at.patrol.removedAt) return 'gone';
	if (!at.member.removedAt) return 'already';
	const present = await tx.select({ id: schema.member.id }).from(schema.member).where(eq(schema.member.patrolId, at.patrol.id));
	if (present.length >= MAX_MEMBERS) return 'full';
	await tx.update(schema.memberWithRemoved).set(NOT_REMOVED).where(eq(schema.memberWithRemoved.id, memberId));
	await recordChange(tx, competitionId, 'patrol', at.patrol.id);
	return 'restored';
}

/** `present`: it is not removed, and only what is removed can be deleted. */
export type DeletedForever = 'deleted' | 'present' | 'gone';

/** Commands about the patrol: a volunteer's (the id is one level down), a station lead's correction, or their decision about a conflict. */
const sentAbout = (patrolId: string) => {
	const sent = schema.command.payload;
	return sql`(${sent}->'payload'->>'patrolId' = ${patrolId} or ${sent}->>'patrolId' = ${patrolId}
		or ${sent}->>'conflictId' in (select ${schema.conflict.id}::text from ${schema.conflict} where ${schema.conflict.patrolId} = ${patrolId}))`;
};

/**
 * Deletes a removed patrol for good, with everything about it, also what phones sent (their comments are in
 * the command log). Only its number stays, so that nobody else gets it. Owners only: the caller checks that.
 */
export async function deletePatrolForever(tx: Tx, competitionId: string, id: string, by: Actor): Promise<DeletedForever> {
	const comp = await lockCompetition(tx, competitionId);
	const patrol = comp && (await lockedPatrol(tx, competitionId, id));
	if (!patrol) return 'gone';
	if (!patrol.removedAt) return 'present';
	const members = await tx.$count(schema.memberWithRemoved, eq(schema.memberWithRemoved.patrolId, id));
	const scores = await tx.$count(schema.score, eq(schema.score.patrolId, id));
	const reports = await tx.$count(schema.report, eq(schema.report.patrolId, id));
	await tx.insert(schema.retiredPatrolNumber).values({ competitionId, number: patrol.number }).onConflictDoNothing();
	await tx
		.update(schema.command)
		.set({ payload: {}, resultDetail: null })
		.where(and(eq(schema.command.competitionId, competitionId), sentAbout(id)));
	await tx.delete(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, id));
	await writeAudit(tx, by, {
		action: 'patrol.delete_permanently',
		targetType: 'competition',
		targetId: competitionId,
		competitionId,
		details: { patrolId: id, members, scores, reports }
	});
	return 'deleted';
}

/**
 * Whether a removed patrol's contact details go when the member is permanently deleted: they are the contact.
 * "Samma som patrulledare" without a patrol leader names nobody, and may be about any of them.
 */
function contactGoesWith(
	patrol: Pick<typeof schema.patrolWithRemoved.$inferSelect, 'contactIsLeader' | 'contactName'>,
	member: { isLeader: boolean; firstName: string; lastName: string },
	hasLeader: boolean
): boolean {
	if (patrol.contactIsLeader) return member.isLeader || !hasLeader;
	return sameName(patrol.contactName ?? '', fullName(member));
}

/**
 * Deletes a member for good, who is removed or whose patrol is. When they are the contact of a removed
 * patrol, the contact details go too (`contactGoesWith`). A patrol that is present keeps its contact:
 * somebody must be reachable. Owners only: the caller checks that.
 */
export async function deleteMemberForever(tx: Tx, competitionId: string, memberId: string, by: Actor): Promise<DeletedForever> {
	if (!(await holdCompetition(tx, competitionId))) return 'gone';
	const at = await lockedMember(tx, competitionId, memberId);
	if (!at) return 'gone';
	if (!at.member.removedAt && !at.patrol.removedAt) return 'present';
	const m = schema.memberWithRemoved;
	const leaders = await tx.$count(m, and(eq(m.patrolId, at.patrol.id), m.isLeader));
	await tx.delete(m).where(eq(m.id, memberId));
	if (at.patrol.removedAt && contactGoesWith(at.patrol, at.member, leaders > 0))
		await tx
			.update(schema.patrolWithRemoved)
			.set({ contactIsLeader: false, contactName: null, contactPhone: null, contactEmail: null, contactMemberNo: null })
			.where(eq(schema.patrolWithRemoved.id, at.patrol.id));
	await writeAudit(tx, by, {
		action: DELETE_MEMBER,
		targetType: 'competition',
		targetId: competitionId,
		competitionId,
		details: { patrolId: at.patrol.id, memberId }
	});
	return 'deleted';
}

/**
 * What is removed in a competition, latest first. `patrols` have all their members, those removed earlier
 * marked by their own `removedAt`, and with `contactGoes` when permanent deletion takes the contact details too.
 * `members` are the removed ones of patrols that are present. With `patrolId`: only that patrol and its members.
 */
export async function removedIn(competitionId: string, { patrolId, q = db }: { patrolId?: string; q?: Queryable } = {}) {
	const p = schema.patrolWithRemoved;
	const m = schema.memberWithRemoved;
	const here = and(eq(p.competitionId, competitionId), patrolId === undefined ? undefined : eq(p.id, patrolId));
	const countOf = (t: typeof schema.score | typeof schema.report) => sql<number>`(select count(*)::int from ${t} where ${t.patrolId} = "patrol"."id")`;
	const patrols = await q
		.select({
			id: p.id,
			number: p.number,
			name: p.name,
			troop: p.troop,
			trackId: p.trackId,
			status: p.status,
			contactMemberNo: p.contactMemberNo,
			contactIsLeader: p.contactIsLeader,
			contactName: p.contactName,
			removedAt: sql<Date>`${p.removedAt}`.mapWith(p.removedAt),
			removedBy: schema.appUser.name,
			removedVia: p.removedVia,
			scores: countOf(schema.score),
			reports: countOf(schema.report)
		})
		.from(p)
		.leftJoin(schema.appUser, eq(schema.appUser.id, p.removedBy))
		.where(and(here, isNotNull(p.removedAt)))
		.orderBy(desc(p.removedAt), asc(p.number));
	const members = await q
		.select({
			id: m.id,
			patrolId: m.patrolId,
			patrolNumber: p.number,
			patrolName: p.name,
			firstName: m.firstName,
			lastName: m.lastName,
			troopText: m.troopText,
			isLeader: m.isLeader,
			removedAt: m.removedAt,
			removedBy: schema.appUser.name,
			removedVia: m.removedVia,
			patrolRemoved: sql<boolean>`${p.removedAt} is not null`
		})
		.from(m)
		.innerJoin(p, eq(p.id, m.patrolId))
		.leftJoin(schema.appUser, eq(schema.appUser.id, m.removedBy))
		.where(and(here, or(isNotNull(m.removedAt), isNotNull(p.removedAt))))
		.orderBy(desc(m.removedAt), asc(m.lastName), asc(m.firstName));
	const ofRemoved = Map.groupBy(
		members.filter((x) => x.patrolRemoved),
		(x) => x.patrolId
	);
	return {
		patrols: patrols.map(({ contactIsLeader, contactName, ...x }) => {
			const own = ofRemoved.get(x.id) ?? [];
			const hasLeader = own.some((m) => m.isLeader);
			return { ...x, members: own.map((m) => ({ ...m, contactGoes: contactGoesWith({ contactIsLeader, contactName }, m, hasLeader) })) };
		}),
		members: members.flatMap(({ patrolRemoved, removedAt, ...x }) => (patrolRemoved || !removedAt ? [] : [{ ...x, removedAt }]))
	};
}

/** How many patrols have the class, or start at the station: a removed one would come back without it. */
export async function patrolsWith(where: { trackId: string } | { startStationId: string }): Promise<{ present: number; removed: number }> {
	const p = schema.patrolWithRemoved;
	const [{ all, removed }] = await db
		.select({ all: count(), removed: count(p.removedAt) })
		.from(p)
		.where('trackId' in where ? eq(p.trackId, where.trackId) : eq(p.startStationId, where.startStationId));
	return { present: all - removed, removed };
}

/** Whether the competition has a removed patrol with this id or number. */
export async function isRemoved(competitionId: string, which: { id: string } | { number: number }): Promise<boolean> {
	const p = schema.patrolWithRemoved;
	const it = 'id' in which ? eq(p.id, which.id) : eq(p.number, which.number);
	return (await db.$count(p, and(eq(p.competitionId, competitionId), it, isNotNull(p.removedAt)))) > 0;
}

/** Changes whenever a patrol is removed or restored: for what is kept in memory and must not outlive that. */
export async function removalMark(competitionId: string): Promise<string> {
	const p = schema.patrolWithRemoved;
	const rows = await db
		.select({ id: p.id })
		.from(p)
		.where(and(eq(p.competitionId, competitionId), isNotNull(p.removedAt)))
		.orderBy(asc(p.id));
	return rows.map((r) => r.id).join();
}
