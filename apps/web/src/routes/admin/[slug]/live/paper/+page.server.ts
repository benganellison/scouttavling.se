import { redirect } from '@sveltejs/kit';
import { requireCompetition } from '#lib/server/auth.ts';
import { isRemoved } from '#lib/server/patrols.ts';
import { mayRestore } from '../../patrols/removal.server.ts';

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	return { comp: { slug: comp.slug, name: comp.name, backupMode: comp.backupMode } };
}

export const actions = {
	go: async (event) => {
		const { comp, roles } = await requireCompetition(event, event.params.slug);
		const nr = Number((await event.request.formData()).get('nr'));
		if (!Number.isInteger(nr) || nr <= 0) return { message: 'Ange ett patrullnummer' };
		if (await isRemoved(comp.id, { number: nr })) return { message: `Patrull ${nr} är borttagen.`, removed: { mayRestore: mayRestore(roles) } };
		redirect(303, `/admin/${comp.slug}/patrol/${nr}`);
	}
};
