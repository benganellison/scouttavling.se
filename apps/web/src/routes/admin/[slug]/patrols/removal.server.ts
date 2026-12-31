import { error, fail } from '@sveltejs/kit';
import type { RequestEvent } from '@sveltejs/kit';
import { and, eq } from 'drizzle-orm';
import { fullName } from '#lib/patrolLeader.ts';
import { MAX_MEMBERS } from '#lib/registration/rules.ts';
import { forgetConflictAcks } from '#lib/server/alarmAcks.ts';
import { requireCompetition, type CompetitionRole } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { deleteMemberForever, deletePatrolForever, removedIn, restoreMember, restorePatrol, type DeletedForever } from '#lib/server/patrols.ts';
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

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const uuids = (values: unknown[]) => values.map(String).filter((v) => UUID.test(v));

const ok = (text: string) => ({ removal: { tone: 'ok', text } satisfies RemovalAnswer as RemovalAnswer });
const warn = (text: string, full?: string) => fail(409, { removal: { tone: 'warn', text, full } satisfies RemovalAnswer as RemovalAnswer });

const PATROL_GONE = 'Patrullen finns inte längre. Den kan vara raderad permanent.';
const MEMBER_GONE =
	'Medlemmen går inte att återställa: medlemmen är raderad permanent, eller så är hela patrullen borttagen. Återställ i så fall patrullen först.';

/** Rolls the restore back until the organiser has said yes to one patrol more than the limit. */
class Full extends Error {}

/** Brings patrols and members back. For every page that offers it. */
export const restoreActions = {
	restorePatrol: async (event: RequestEvent) => {
		const { comp } = await requireCompetition(event, event.params.slug!, RESTORERS);
		const form = await event.request.formData();
		const [id] = uuids([form.get('id')]);
		if (!id) return warn(PATROL_GONE);
		const which = (await removedIn(comp.id)).patrols.find((p) => p.id === id);
		const name = which ? `${which.number} ${which.name}` : '';
		try {
			const { result, overFull } = await db.transaction(async (tx) => {
				const res = await restorePatrol(tx, comp.id, id);
				if (res.overFull && form.get('anyway') !== '1') throw new Full();
				return res;
			});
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
	},
	/** One or several `id`, all brought back or, where the patrol is full, said not to be. */
	restoreMembers: async (event: RequestEvent) => {
		const { comp } = await requireCompetition(event, event.params.slug!, RESTORERS);
		const ids = uuids((await event.request.formData()).getAll('id'));
		const removed = new Map((await removedIn(comp.id)).members.map((m) => [m.id, m]));
		const results = await db.transaction(async (tx) => {
			const out: { id: string; result: Awaited<ReturnType<typeof restoreMember>> }[] = [];
			for (const id of ids) out.push({ id, result: await restoreMember(tx, comp.id, id) });
			return out;
		});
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
	}
};

/** "Radera permanent": only on Borttagna. */
export const deleteActions = {
	deletePatrol: async (event: RequestEvent) => {
		const { comp, user, id } = await toDelete(event);
		const result: DeletedForever = id ? await db.transaction((tx) => deletePatrolForever(tx, comp.id, id, { kind: 'user', userId: user.id })) : 'gone';
		if (result === 'deleted') return ok('Patrullen är raderad permanent.');
		return warn(result === 'present' ? 'Patrullen är återställd av någon annan, och raderades inte.' : 'Patrullen är redan raderad permanent.');
	},
	deleteMember: async (event: RequestEvent) => {
		const { comp, user, id } = await toDelete(event);
		const result: DeletedForever = id ? await db.transaction((tx) => deleteMemberForever(tx, comp.id, id, { kind: 'user', userId: user.id })) : 'gone';
		if (result === 'deleted') return ok('Medlemmen är raderad permanent.');
		return warn(result === 'present' ? 'Medlemmen är återställd av någon annan, och raderades inte.' : 'Medlemmen är redan raderad permanent.');
	}
};

async function toDelete(event: RequestEvent) {
	const { comp, user } = await requireCompetition(event, event.params.slug!, DELETERS);
	const [id] = uuids([(await event.request.formData()).get('id')]);
	return { comp, user, id };
}

async function hasLeader(patrolId: string) {
	const rows = await db
		.select({ id: schema.member.id })
		.from(schema.member)
		.where(and(eq(schema.member.patrolId, patrolId), eq(schema.member.isLeader, true)));
	return rows.length > 0;
}

const listed = (names: string[]) => new Intl.ListFormat('sv').format(names);

/**
 * What the patrol list can offer to undo, from its address right after a removal: `?removed=<patrol>` or
 * `?members=<member>,…`. Only what is still removed. HQ may remove members but not restore them, so they
 * are only told how many.
 */
export async function undoFor(competitionId: string, search: URLSearchParams, roles: CompetitionRole[]): Promise<Undo | null> {
	const [patrolId] = uuids([search.get('removed')]);
	const memberIds = uuids((search.get('members') ?? '').split(','));
	if (!patrolId && !memberIds.length) return null;
	const removed = await removedIn(competitionId);
	const patrol = removed.patrols.find((p) => p.id === patrolId);
	const members = removed.members.filter((m) => memberIds.includes(m.id));
	if (!mayRestore(roles)) return members.length ? { kind: 'told', count: members.length } : null;
	if (patrol) return { kind: 'patrol', ids: [patrol.id], number: patrol.number, name: patrol.name };
	if (!members.length) return null;
	return { kind: 'members', ids: members.map((m) => m.id), number: members[0].patrolNumber, name: members[0].patrolName, members: members.map(fullName) };
}

export async function isRemoved(competitionId: string, which: { id?: string; number?: number }): Promise<boolean> {
	return (await removedIn(competitionId)).patrols.some((p) => p.id === which.id || p.number === which.number);
}

/** 404 for a patrol that isn't there, and where to look when it is removed. */
export async function patrolMissing(competitionId: string, which: { id?: string; number?: number }): Promise<never> {
	const removed = await isRemoved(competitionId, which);
	error(404, removed ? 'Patrullen är borttagen. Ägare och arrangörer hittar den under Patruller → Borttagna.' : 'Patrullen finns inte');
}
