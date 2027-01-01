import { count, inArray } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { inCompetition } from '#lib/server/inCompetition.ts';
import { byOrganiser, updatePatrol } from '#lib/server/patrols.ts';
import { loadPatrols, loadStations, loadTracks } from '#lib/server/prep.ts';
import { mayRestore, restoreActions, undoFor } from './removal.server.ts';

export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const [tracks, { stations }, patrols, undo] = await Promise.all([
		loadTracks(comp.id),
		loadStations(comp.id),
		loadPatrols(comp.id),
		undoFor(comp.id, event.url.searchParams, roles)
	]);
	const ids = patrols.map((p) => p.id);
	const counts = ids.length
		? await db
				.select({ patrolId: schema.member.patrolId, n: count() })
				.from(schema.member)
				.where(inArray(schema.member.patrolId, ids))
				.groupBy(schema.member.patrolId)
		: [];
	const memberCount = new Map(counts.map((c) => [c.patrolId, c.n]));
	const trackName = new Map(tracks.map((t) => [t.id, t.name]));
	const station = new Map(stations.map((s) => [s.id, s]));
	return {
		competition: { slug: comp.slug, name: comp.name },
		undo,
		mayRestore: mayRestore(roles),
		tracks: tracks.map((t) => ({ id: t.id, name: t.name })),
		patrols: patrols.map((p) => ({
			id: p.id,
			number: p.number,
			name: p.name,
			trackId: p.trackId,
			track: p.trackId ? (trackName.get(p.trackId) ?? '') : '',
			troop: p.troop,
			contactName: p.contactName ?? '',
			contactPhone: p.contactPhone ?? '',
			members: memberCount.get(p.id) ?? 0,
			status: p.status,
			start: p.startStationId ? { code: station.get(p.startStationId)?.code ?? '?', name: station.get(p.startStationId)?.name ?? '' } : null,
			startLocked: p.startLocked,
			paid: p.paid
		}))
	};
}

export const actions = {
	...restoreActions,
	togglePaid: async (event) => {
		const { comp, user } = await requireCompetition(event, event.params.slug);
		const form = await event.request.formData();
		const id = String(form.get('id') ?? '');
		const paid = form.get('paid') === '1';
		await inCompetition(comp.id, (c) => updatePatrol(c, id, { paid }, byOrganiser(user.id)));
		return { ok: true };
	}
};
