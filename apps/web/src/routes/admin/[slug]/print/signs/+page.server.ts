import { loadBranding } from '#lib/server/assets.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { loadStations } from '#lib/server/prep.ts';

/** The signs to put up at the stations: number and name. The codes are on sheets of their own (../volunteers, ../leads). */
export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	const { stations } = await loadStations(comp.id);
	return {
		competition: { slug: comp.slug, name: comp.name },
		branding: await loadBranding(comp),
		signs: stations.map((s) => ({ id: s.id, code: s.code, name: s.name }))
	};
}
