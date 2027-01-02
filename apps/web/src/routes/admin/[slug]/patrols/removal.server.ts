import { error, fail } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import * as v from 'valibot';
import { fullName } from '#lib/patrolLeader.ts';
import { MAX_MEMBERS } from '#lib/registration/rules.ts';
import { forgetConflictAcks } from '#lib/server/alarmAcks.ts';
import { requireCompetition, type CompetitionRole } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { checkField, formInput, parseForm } from '#lib/server/forms.ts';
import { inCompetition, unlessArchived } from '#lib/server/inCompetition.ts';
import { deleteMemberForever, deletePatrolForever, isRemoved, removedIn, restoreMembers, restorePatrol, type DeletedForever } from '#lib/server/patrols.ts';
import { listed } from '#lib/words.ts';
import type { RemovalAnswer, Undo } from '#lib/ui/patrols/removal.ts';

/**
 * Server side of "Borttagna", "Ångra" and the removed members in a patrol's form: who may do it, and what
 * the organiser is told. The rules for removed patrols and members are in lib/server/patrols.ts.
 */

/** May remove patrols, and list and restore what is removed. */
export const RESTORERS: CompetitionRole[] = ['owner', 'organiser'];
/** May delete permanently: only owners, as with a competition's other personal data. */
const DELETERS: CompetitionRole[] = ['owner'];

export const mayRestore = (roles: CompetitionRole[]) => roles.some((r) => RESTORERS.includes(r));
export const mayDelete = (roles: CompetitionRole[]) => roles.some((r) => DELETERS.includes(r));

const idField = v.pipe(v.string(), v.uuid());
/** `anyway`: also into a full competition. */
const RestorePatrolSchema = v.object({ id: idField, anyway: v.optional(v.literal('1')) });
const RestoreMembersSchema = v.object({ id: v.array(idField) });
const DeleteSchema = v.object({ id: idField });

const ok = (text: string) => ({ removal: { tone: 'ok', text } satisfies RemovalAnswer as RemovalAnswer });
const warn = (text: string, full?: string) => fail(409, { removal: { tone: 'warn', text, full } satisfies RemovalAnswer as RemovalAnswer });

const PATROL_GONE = 'Patrullen finns inte längre. Den kan vara raderad permanent.';
const MEMBER_GONE =
	'Medlemmen går inte att återställa: medlemmen är raderad permanent, eller så är hela patrullen borttagen. Återställ i så fall patrullen först.';

/** Rolls the restore back until the organiser has said yes to one patrol more than the limit. */
class Full extends Error {}

/** The notice also says when the competition is archived, whichever action it is. */
const orArchived =
	<A>(action: (event: RequestEvent) => Promise<A>) =>
	(event: RequestEvent) =>
		unlessArchived(
			() => action(event),
			(text) => warn(text)
		);

/** Brings patrols and members back. For every page that offers it. */
export const restoreActions = {
	restorePatrol: orArchived(async (event) => {
		const { comp, right } = await requireCompetition(event, event.params.slug!, RESTORERS);
		const form = parseForm(RestorePatrolSchema, formInput(await event.request.formData()));
		if (!form.ok) return warn(PATROL_GONE);
		const { id, anyway } = form.data;
		const [which] = (await removedIn(comp.id, { patrolId: id })).patrols;
		const name = which ? `${which.number} ${which.name}` : '';
		try {
			const { result, overFull } = await inCompetition(
				right,
				async (c) => {
					const res = await restorePatrol(c, id);
					if (res.overFull && !anyway) throw new Full();
					return res;
				},
				{ lock: 'edit' }
			);
			if (result === 'restored') forgetConflictAcks(comp.id);
			if (result === 'gone') return warn(PATROL_GONE);
			if (result === 'already') return ok('Patrullen är redan återställd.');
			if (overFull)
				return {
					removal: { tone: 'warn', text: `Patrull ${name} är återställd. Tävlingen har nu fler patruller än gränsen på ${comp.maxPatrols}.` } as RemovalAnswer
				};
			return ok(`Patrull ${name} är återställd, med medlemmar, poäng och rapporter.`);
		} catch (e) {
			if (!(e instanceof Full)) throw e;
			return warn(`Tävlingen är full (högst ${comp.maxPatrols} patruller). Vill du återställa patrull ${name} ändå?`, id);
		}
	}),
	/** One or several `id`, all brought back or, where the patrol is full, said not to be. */
	restoreMembers: orArchived(async (event) => {
		const { comp, right } = await requireCompetition(event, event.params.slug!, RESTORERS);
		const form = parseForm(RestoreMembersSchema, formInput(await event.request.formData(), ['id']));
		if (!form.ok) return warn(MEMBER_GONE);
		const ids = form.data.id;
		const removed = new Map((await removedIn(comp.id)).members.map((m) => [m.id, m]));
		const results = await inCompetition(right, (c) => restoreMembers(c, ids));
		const names = (result: string) => results.filter((r) => r.result === result && removed.has(r.id)).map((r) => fullName(removed.get(r.id)!));
		const [back, full] = [names('restored'), names('full')];
		const patrol = removed.get(ids[0]);
		const text: string[] = [];
		if (back.length)
			text.push(`${listed(back)} är ${back.length === 1 ? 'återställd' : 'återställda'} i patrull ${patrol!.patrolNumber} ${patrol!.patrolName}.`);
		if (back.length && !(await hasLeader(patrol!.patrolId))) text.push('Patrulledare saknas: välj en i patrullens formulär.');
		if (full.length) text.push(`${listed(full)} kunde inte återställas: patrullen har redan ${MAX_MEMBERS} medlemmar. Ta bort någon annan först.`);
		if (full.length) return warn(text.join(' '));
		if (text.length) return ok(text.join(' '));
		return results.some((r) => r.result === 'already') ? ok('Medlemmen är redan återställd.') : warn(MEMBER_GONE);
	})
};

/** "Radera permanent": only on Borttagna. */
export const deleteActions = {
	deletePatrol: orArchived(async (event) => {
		const { right, user, id } = await toDelete(event);
		const result: DeletedForever = id
			? await inCompetition(right, (c) => deletePatrolForever(c, id, { kind: 'user', userId: user.id }), { lock: 'edit' })
			: 'gone';
		if (result === 'deleted') return ok('Patrullen är raderad permanent.');
		return warn(result === 'present' ? 'Patrullen är återställd av någon annan, och raderades inte.' : 'Patrullen är redan raderad permanent.');
	}),
	deleteMember: orArchived(async (event) => {
		const { right, user, id } = await toDelete(event);
		const result: DeletedForever = id ? await inCompetition(right, (c) => deleteMemberForever(c, id, { kind: 'user', userId: user.id })) : 'gone';
		if (result === 'deleted') return ok('Medlemmen är raderad permanent.');
		return warn(result === 'present' ? 'Medlemmen är återställd av någon annan, och raderades inte.' : 'Medlemmen är redan raderad permanent.');
	})
};

async function toDelete(event: RequestEvent) {
	const { right, user } = await requireCompetition(event, event.params.slug!, DELETERS);
	const form = parseForm(DeleteSchema, formInput(await event.request.formData()));
	return { right, user, id: form.ok ? form.data.id : null };
}

async function hasLeader(patrolId: string) {
	const rows = await db
		.select({ id: schema.member.id })
		.from(schema.member)
		.where(and(eq(schema.member.patrolId, patrolId), eq(schema.member.isLeader, true)));
	return rows.length > 0;
}

/**
 * What the patrol list can offer to undo, from its address right after a removal: `?removed=<patrol>` or
 * `?members=<member>,…`. Only what is still removed. The hq role may remove members but not restore them, so they
 * are only told how many.
 */
export async function undoFor(competitionId: string, search: URLSearchParams, roles: CompetitionRole[]): Promise<Undo | null> {
	const isId = (value: unknown) => checkField(idField, value) === null;
	const patrolId = search.get('removed');
	const memberIds = (search.get('members') ?? '').split(',').filter(isId);
	if (!isId(patrolId) && !memberIds.length) return null;
	const removed = await removedIn(competitionId);
	const patrol = removed.patrols.find((p) => p.id === patrolId);
	const members = removed.members.filter((m) => memberIds.includes(m.id));
	if (!mayRestore(roles)) return members.length ? { kind: 'told', count: members.length } : null;
	if (patrol) return { kind: 'patrol', ids: [patrol.id], number: patrol.number, name: patrol.name };
	if (!members.length) return null;
	return { kind: 'members', ids: members.map((m) => m.id), number: members[0].patrolNumber, name: members[0].patrolName, members: members.map(fullName) };
}

/** 404 for a patrol that isn't there, and where to look when it is removed. */
export async function patrolMissing(competitionId: string, which: { id: string } | { number: number }): Promise<never> {
	const removed = await isRemoved(competitionId, which);
	error(404, removed ? 'Patrullen är borttagen. Ägare och arrangörer hittar den under Patruller → Borttagna.' : 'Patrullen finns inte');
}
