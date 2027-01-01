import { loadBranding } from '#lib/server/assets.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { loadStations } from '#lib/server/prep.ts';
import { codeSheets, createMissingLeadInvites } from '#lib/server/invites.ts';

/** The station leads' codes, one page each. Never on the signs, which hang at the stations. `?s=`: only that station's. */
export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const { stations } = await loadStations(comp.id);
	return {
		competition: { slug: comp.slug, name: comp.name },
		branding: await loadBranding(comp),
		...(await codeSheets(comp, stations, event.url, { lead: true })),
		canManage: roles.includes('owner') || roles.includes('organiser')
	};
}

export const actions = {
	/** Creates codes for stations that have none (or whose code can no longer be shown). */
	createMissing: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const { stations } = await loadStations(comp.id);
		await createMissingLeadInvites(
			comp,
			stations.map((s) => s.id)
		);
		return { created: true };
	}
};
