import { loadBranding } from '#lib/server/assets.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { db } from '#lib/server/db/index.ts';
import { loadStations } from '#lib/server/prep.ts';
import { activeInvites, decryptSecret, inviteUrl, publicOrigin, qrSvg, rotateInvite } from '#lib/server/invites.ts';

/** The station leads' codes, one page each. Never on the signs, which hang at the stations. `?s=`: only that station's. */
export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const { stations } = await loadStations(comp.id);
	const invites = await activeInvites(comp.id, { lead: true });
	const origin = publicOrigin(event.url);
	const only = event.url.searchParams.get('s');
	const wanted = only ? stations.filter((s) => s.id === only) : stations;
	const sheets: { id: string; code: string; name: string; qr: string }[] = [];
	for (const s of wanted) {
		const inv = invites.get(s.id);
		const secret = inv && (await decryptSecret(comp.patrolCodeKey, inv.secretEnc));
		if (secret) sheets.push({ id: s.id, code: s.code, name: s.name, qr: await qrSvg(inviteUrl(origin, secret), { margin: 0 }) });
	}
	return {
		competition: { slug: comp.slug, name: comp.name },
		branding: await loadBranding(comp),
		sheets,
		missing: only ? 0 : wanted.length - sheets.length,
		canManage: roles.includes('owner') || roles.includes('organiser')
	};
}

export const actions = {
	/** Creates codes for stations that have none (or whose code can no longer be shown). */
	createMissing: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const { stations } = await loadStations(comp.id);
		const invites = await activeInvites(comp.id, { lead: true });
		await db.transaction(async (tx) => {
			for (const s of stations) {
				const inv = invites.get(s.id);
				if (inv && (await decryptSecret(comp.patrolCodeKey, inv.secretEnc))) continue;
				await rotateInvite(tx, comp, s.id, { lead: true });
			}
		});
		return { created: true };
	}
};
