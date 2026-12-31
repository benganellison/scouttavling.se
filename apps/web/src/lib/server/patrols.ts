/**
 * The one way to save a patrol with its contact and members: registration, the organiser's form,
 * import and the manage link each validate their own input and then come here. This module owns the
 * patrol number, the date paid, the members (who keep their row, and their kår, while they remain)
 * and the change notice to phones. Status changes go through setPatrolStatus.
 *
 * A key that is absent means "not mentioned": an update leaves the value alone, a new patrol gets the
 * default. `''`, `null` and `[]` mean "empty" and are saved as such.
 *
 * Lock order: the competition (only when patrols are created, for the numbers), then the patrol, then
 * change_seq in recordChange (see scores.ts). An edit never locks the competition.
 */
import type { PatrolStatusValue } from '@scouttavling/domain';
import { and, asc, eq, inArray, max, sql } from 'drizzle-orm';
import { db, schema, type CompRow, type Queryable, type Tx } from './db/index.ts';
import { recordChange } from './changes.ts';
import { setPatrolStatus } from './patrolStatus.ts';
import { lockPatrol } from './scores.ts';

export interface MemberValues {
	firstName: string;
	lastName: string;
	troopText?: string;
}

/** What a way in can say about a patrol. Contact fields: `''` is empty. */
export interface PatrolValues {
	number?: number;
	name?: string;
	troop?: string;
	/** null = no class. */
	trackId?: string | null;
	contactName?: string;
	contactPhone?: string;
	contactEmail?: string;
	contactMemberNo?: string;
	paid?: boolean;
	status?: PatrolStatusValue;
	members?: MemberValues[];
}

/** The private links registration makes together with the patrol (hashes only, see registration.ts). */
type PatrolLinks = Pick<typeof schema.patrol.$inferInsert, 'manageTokenHash' | 'followTokenHash' | 'followTokenEnc'>;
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
		.select({ n: max(schema.patrol.number) })
		.from(schema.patrol)
		.where(eq(schema.patrol.competitionId, competitionId));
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
		await tx.select({ id: schema.patrol.id }).from(schema.patrol).where(inArray(schema.patrol.id, known)).orderBy(asc(schema.patrol.id)).for('update');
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
			.insert(schema.patrol)
			.values({ ...row, number })
			.onConflictDoNothing({ target: [schema.patrol.competitionId, schema.patrol.number] })
			.returning({ id: schema.patrol.id, number: schema.patrol.number });
		if (!created && values.number !== undefined) throw new PatrolNumberTaken(number);
	}
	if (values.status && values.status !== 'registered')
		await setPatrolStatus(tx, { competitionId, patrolId: created.id, from: 'registered', to: values.status, userId, feed: false });
	if (values.members) await saveMembers(tx, created.id, values.members);
	return created;
}

async function changePatrol(tx: Tx, competitionId: string, id: string, values: PatrolValues, userId: string | null): Promise<boolean> {
	const mine = and(eq(schema.patrol.id, id), eq(schema.patrol.competitionId, competitionId));
	const [cur] = await tx.select({ status: schema.patrol.status }).from(schema.patrol).where(mine);
	if (!cur) return false;
	const set = {
		...columns(values),
		// Set the first time "Betald" is ticked (saving again keeps the date), cleared when unticked.
		paidAt: values.paid === undefined ? undefined : values.paid ? sql`coalesce(${schema.patrol.paidAt}, now())` : null
	};
	if (Object.values(set).some((v) => v !== undefined)) {
		try {
			await tx.update(schema.patrol).set(set).where(mine);
		} catch (e) {
			const cause = (e as { cause?: { constraint_name?: string } }).cause;
			if (values.number !== undefined && cause?.constraint_name === 'patrol_comp_number') throw new PatrolNumberTaken(values.number);
			throw e;
		}
	}
	if (values.status && values.status !== cur.status)
		await setPatrolStatus(tx, { competitionId, patrolId: id, from: cur.status, to: values.status, userId, feed: false });
	if (values.members) await saveMembers(tx, id, values.members);
	return true;
}

/**
 * Makes `wanted` the patrol's members. A member who remains (same name) keeps their row, so anything
 * that refers to a member still does after the save, and their kår when it isn't mentioned.
 */
async function saveMembers(tx: Tx, patrolId: string, wanted: MemberValues[]) {
	const left = await tx.select().from(schema.member).where(eq(schema.member.patrolId, patrolId));
	const key = (s: string) => s.trim().toLowerCase();
	const sameName = (a: MemberValues, b: MemberValues) => key(a.firstName) === key(b.firstName) && key(a.lastName) === key(b.lastName);
	const take = (i: number) => (i < 0 ? undefined : left.splice(i, 1)[0]);
	// Name and kår first: two members can have the same name.
	const exact = wanted.map((m) => take(left.findIndex((o) => sameName(o, m) && o.troopText === m.troopText)));
	const kept = wanted.map((m, i) => exact[i] ?? take(left.findIndex((o) => sameName(o, m))));

	if (left.length)
		await tx.delete(schema.member).where(
			inArray(
				schema.member.id,
				left.map((m) => m.id)
			)
		);
	const added: (typeof schema.member.$inferInsert)[] = [];
	for (const [i, { firstName, lastName, troopText }] of wanted.entries()) {
		const old = kept[i];
		if (!old) added.push({ patrolId, firstName, lastName, troopText });
		else if (old.firstName !== firstName || old.lastName !== lastName || (troopText !== undefined && old.troopText !== troopText))
			await tx.update(schema.member).set({ firstName, lastName, troopText }).where(eq(schema.member.id, old.id));
	}
	if (added.length) await tx.insert(schema.member).values(added);
}

/** The mentioned values as columns (undefined = left out of the statement). */
function columns(v: PatrolValues) {
	const contact = (s: string | undefined) => (s === undefined ? undefined : s || null);
	return {
		number: v.number,
		name: v.name,
		troop: v.troop,
		trackId: v.trackId,
		contactName: contact(v.contactName),
		contactPhone: contact(v.contactPhone),
		contactEmail: contact(v.contactEmail?.toLowerCase()),
		contactMemberNo: contact(v.contactMemberNo),
		paid: v.paid
	};
}
