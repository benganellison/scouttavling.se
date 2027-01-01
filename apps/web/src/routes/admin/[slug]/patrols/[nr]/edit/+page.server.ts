import { error, redirect } from '@sveltejs/kit';
import { and, asc, eq } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { patrolColumns } from '#lib/server/contact.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { inCompetition } from '#lib/server/inCompetition.ts';
import { byOrganiser, removePatrol, removedIn } from '#lib/server/patrols.ts';
import { loadTracks } from '#lib/server/prep.ts';
import { afterSave, savePatrol } from '../../patrolForm.server.ts';
import { RESTORERS, mayRestore, patrolMissing, restoreActions } from '../../removal.server.ts';

async function findPatrol(competitionId: string, nr: string) {
	if (!/^\d{1,6}$/.test(nr)) error(404, 'Patrullen finns inte');
	const [p] = await db
		.select(patrolColumns)
		.from(schema.patrol)
		.where(and(eq(schema.patrol.competitionId, competitionId), eq(schema.patrol.number, Number(nr))));
	return p ?? (await patrolMissing(competitionId, { number: Number(nr) }));
}

export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const p = await findPatrol(comp.id, event.params.nr);
	const [tracks, members, scores, removed] = await Promise.all([
		loadTracks(comp.id),
		db.select().from(schema.member).where(eq(schema.member.patrolId, p.id)).orderBy(asc(schema.member.lastName), asc(schema.member.firstName)),
		db.select({ id: schema.score.id }).from(schema.score).where(eq(schema.score.patrolId, p.id)),
		mayRestore(roles) ? removedIn(comp.id, { patrolId: p.id }) : null
	]);
	return {
		competition: { slug: comp.slug, name: comp.name },
		tracks: tracks.map((t) => ({ id: t.id, name: t.name })),
		closed: comp.status === 'closed',
		mayRestore: mayRestore(roles),
		removedMembers: removed?.members ?? [],
		scoreCount: scores.length,
		patrol: {
			name: p.name,
			number: p.number,
			trackId: p.trackId ?? '',
			troop: p.troop,
			contactName: p.contactName ?? '',
			contactIsLeader: p.contactIsLeader,
			contactPhone: p.contactPhone ?? '',
			contactEmail: p.contactEmail ?? '',
			contactMemberNo: p.contactMemberNo ?? '',
			paid: p.paid,
			status: p.status,
			members: members.map((m) => ({ id: m.id, firstName: m.firstName, lastName: m.lastName, troopText: m.troopText, isLeader: m.isLeader }))
		}
	};
}

export const actions = {
	restoreMembers: restoreActions.restoreMembers,
	save: async (event) => {
		const { comp, user, right } = await requireCompetition(event, event.params.slug);
		const p = await findPatrol(comp.id, event.params.nr);
		const res = await savePatrol(right, p.id, await event.request.formData(), user.id);
		if (res.error) return res.error;
		redirect(303, afterSave(comp.slug, res));
	},
	delete: async (event) => {
		const { comp, user, right } = await requireCompetition(event, event.params.slug, RESTORERS);
		const p = await findPatrol(comp.id, event.params.nr);
		await inCompetition(right, (c) => removePatrol(c, p.id, byOrganiser(user.id)));
		redirect(303, `/admin/${comp.slug}/patrols?removed=${p.id}`);
	}
};
