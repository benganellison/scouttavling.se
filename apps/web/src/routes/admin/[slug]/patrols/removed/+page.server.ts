import { requireCompetition } from '#lib/server/auth.ts';
import { removedIn } from '#lib/server/patrols.ts';
import { loadTracks } from '#lib/server/prep.ts';
import { RESTORERS, deleteActions, mayDelete, restoreActions } from '../removal.server.ts';

/** "Borttagna": the one page that shows removed patrols. Owners and organisers; permanent deletion is for owners. */
export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug, RESTORERS);
	const [removed, tracks] = await Promise.all([removedIn(comp.id), loadTracks(comp.id)]);
	const track = new Map(tracks.map((t) => [t.id, t.name]));
	return {
		competition: { slug: comp.slug, name: comp.name },
		closed: comp.status === 'closed',
		mayDelete: mayDelete(roles),
		patrols: removed.patrols.map(({ contactMemberNo: _, trackId, ...p }) => ({ ...p, track: (trackId && track.get(trackId)) || '' })),
		members: removed.members
	};
}

export const actions = { ...restoreActions, ...deleteActions };
