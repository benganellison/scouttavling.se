import { redirect } from '@sveltejs/kit';
import { requireCompetition } from '#lib/server/auth.ts';
import { nextPatrolNumber } from '#lib/server/patrols.ts';
import { loadTracks } from '#lib/server/prep.ts';
import { afterSave, savePatrol } from '../patrolForm.server.ts';

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	const tracks = await loadTracks(comp.id);
	return {
		competition: { slug: comp.slug, name: comp.name },
		tracks: tracks.map((t) => ({ id: t.id, name: t.name })),
		nextNumber: await nextPatrolNumber(comp.id)
	};
}

export const actions = {
	save: async (event) => {
		const { comp, user, right } = await requireCompetition(event, event.params.slug);
		const res = await savePatrol(right, null, await event.request.formData(), user.id);
		if (res.error) return res.error;
		redirect(303, afterSave(comp.slug, res));
	}
};
