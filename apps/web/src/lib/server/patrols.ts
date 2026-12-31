/**
 * The one way to save a patrol with its contact and members: registration, the organiser's form,
 * import and the manage link each validate their own input and then come here. This module owns the
 * patrol number, the date paid, the members (who keep their row, and their kår, while they remain),
 * who of them is patrol leader, and the change notice to phones. Status changes go through setPatrolStatus.
 *
 * A key that is absent means "not mentioned": an update leaves the value alone, a new patrol gets the
 * default. `''`, `null` and `[]` mean "empty" and are saved as such. One exception: the contact's member
 * number goes with the contact, so a save that brings in another one without mentioning a number clears it.
 *
 * Lock order: the competition (only when patrols are created, for the numbers), then the patrol, then
 * change_seq in recordChange (see scores.ts). An edit never locks the competition.
 */
import { randomUUID } from 'node:crypto';
import type { PatrolStatusValue } from '@scouttavling/domain';
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import { fullName, matchMembers, memberNamed, sameName } from '../patrolLeader.ts';
import { db, schema, type CompRow, type Queryable, type Tx } from './db/index.ts';
import { recordChange } from './changes.ts';
import { patrolColumns } from './contact.ts';
import { setPatrolStatus } from './patrolStatus.ts';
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

/** The number the next new patrol gets (withdrawn patrols keep theirs). */
export async function nextPatrolNumber(competitionId: string, q: Queryable = db): Promise<number> {
	const [row] = await q
		.select({ n: max(schema.patrolWithRemoved.number) })
		.from(schema.patrolWithRemoved)
		.where(eq(schema.patrolWithRemoved.competitionId, competitionId));
	return row?.n ? row.n + 1 : 101;
}

/**
 * Take this before deciding what to create (is there a spot left? is the patrol new?): one at a time
 * per competition. "No key update", because "update" would also stop phones from saving scores.
 */
export async function lockForNewPatrols(tx: Tx, competitionId: string): Promise<CompRow> {
	const [comp] = await tx.select().from(schema.competition).where(eq(schema.competition.id, competitionId)).for('no key update');
	return comp;
}

/** Creates a patrol and tells phones. Without a number it gets the next one; a typed one can throw PatrolNumberTaken. */
export async function createPatrol(tx: Tx, competitionId: string, values: NewPatrol, userId: string | null = null) {
	await lockForNewPatrols(tx, competitionId);
	const patrol = await insertPatrol(tx, competitionId, values, userId);
	await recordChange(tx, competitionId, 'patrol', patrol.id);
	return patrol;
}

/** Changes what `values` mentions and tells phones. False when the competition has no such patrol (any more). */
export async function updatePatrol(tx: Tx, competitionId: string, id: string, values: PatrolValues, userId: string | null = null): Promise<boolean> {
	await lockPatrol(tx, id);
	if (!(await changePatrol(tx, competitionId, id, values, userId))) return false;
	await recordChange(tx, competitionId, 'patrol', id);
	return true;
}

export type PatrolSave = { id: null; values: NewPatrol } | { id: string; values: PatrolValues };

/**
 * Many patrols as one change (import): phones reload the list once. Returns the patrols' ids in the
 * same order; throws when a patrol to update is gone.
 */
export async function savePatrols(tx: Tx, competitionId: string, saves: PatrolSave[], userId: string | null = null): Promise<string[]> {
	if (saves.some((s) => s.id === null)) await lockForNewPatrols(tx, competitionId);
	// All patrols up front and always in the same order, or two saves (or a phone) could wait for each other.
	const known = saves.flatMap((s) => (s.id === null ? [] : [s.id]));
	if (known.length)
		await tx
			.select({ id: schema.patrolWithRemoved.id })
			.from(schema.patrolWithRemoved)
			.where(inArray(schema.patrolWithRemoved.id, known))
			.orderBy(asc(schema.patrolWithRemoved.id))
			.for('update');
	const ids: string[] = [];
	for (const s of saves) {
		if (s.id === null) ids.push((await insertPatrol(tx, competitionId, s.values, userId)).id);
		else if (await changePatrol(tx, competitionId, s.id, s.values, userId)) ids.push(s.id);
		else throw new Error('A patrol to update is gone');
	}
	await recordChange(tx, competitionId, 'patrol', null);
	return ids;
}

async function insertPatrol(tx: Tx, competitionId: string, values: NewPatrol, userId: string | null) {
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
		await setPatrolStatus(tx, { competitionId, patrolId: created.id, from: 'registered', to: values.status, userId, feed: false });
	await saveMembers(tx, created.id, values);
	return created;
}

async function changePatrol(tx: Tx, competitionId: string, id: string, values: PatrolValues, userId: string | null): Promise<boolean> {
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
	const leader = await saveMembers(tx, id, values);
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
	}
	if (values.status && values.status !== cur.status)
		await setPatrolStatus(tx, { competitionId, patrolId: id, from: cur.status, to: values.status, userId, feed: false });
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
async function saveMembers(tx: Tx, patrolId: string, values: PatrolValues) {
	const ids = values.members && (await replaceMembers(tx, patrolId, values.members));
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
 * (`matchMembers`) keeps their row, and their kår when it isn't mentioned.
 */
async function replaceMembers(tx: Tx, patrolId: string, wanted: MemberValues[]): Promise<string[]> {
	const stored = await tx.select().from(schema.member).where(eq(schema.member.patrolId, patrolId));
	const matched = matchMembers(wanted, stored);
	const kept = new Set(matched.map((m) => m.old?.id));
	const gone = stored.filter((m) => !kept.has(m.id)).map((m) => m.id);
	if (gone.length) await tx.delete(schema.memberWithRemoved).where(inArray(schema.memberWithRemoved.id, gone));
	const added: (typeof schema.memberWithRemoved.$inferInsert)[] = [];
	const ids: string[] = [];
	for (const [i, { old, firstName, lastName }] of matched.entries()) {
		const { troopText } = wanted[i];
		ids.push(old?.id ?? randomUUID());
		if (!old) added.push({ id: ids[i], patrolId, firstName, lastName, troopText });
		else if (old.firstName !== firstName || old.lastName !== lastName || (troopText !== undefined && old.troopText !== troopText))
			await tx.update(schema.memberWithRemoved).set({ firstName, lastName, troopText }).where(eq(schema.memberWithRemoved.id, old.id));
	}
	if (added.length) await tx.insert(schema.memberWithRemoved).values(added);
	return ids;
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
