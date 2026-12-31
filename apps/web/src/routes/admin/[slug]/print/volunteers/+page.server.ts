import { loadBranding } from '#lib/server/assets.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { db } from '#lib/server/db/index.ts';
import { loadStations } from '#lib/server/prep.ts';
import { activeInvites, codeSheets, decryptSecret, rotateInvite } from '#lib/server/invites.ts';

/** The volunteers' codes, one page each, to hand out. `?s=`: only that station's. */
export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const { stations } = await loadStations(comp.id);
	return {
		competition: { slug: comp.slug, name: comp.name },
		branding: await loadBranding(comp),
		...(await codeSheets(comp, stations, event.url)),
		canManage: roles.includes('owner') || roles.includes('organiser')
	};
}

export const actions = {
	/** Creates invites for stations that have none (or whose code can no longer be shown). */
	createMissing: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const { stations } = await loadStations(comp.id);
		const invites = await activeInvites(comp.id);
		await db.transaction(async (tx) => {
			for (const s of stations) {
				const inv = invites.get(s.id);
				if (inv && (await decryptSecret(comp.patrolCodeKey, inv.secretEnc))) continue;
				await rotateInvite(tx, comp, s.id);
			}
		});
		return { created: true };
	}
};
