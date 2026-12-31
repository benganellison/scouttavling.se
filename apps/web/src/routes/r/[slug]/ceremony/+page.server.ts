import { requireCompetition } from '#lib/server/auth.ts';
import { removalMark } from '#lib/server/patrols.ts';
import { formatTime } from '#lib/time.ts';
import { getResults, type TrackResults } from '#lib/server/results.ts';
import { loadBranding, loadTrackColors } from '#lib/server/assets.ts';

/** Frozen ceremony snapshots per competition + class; `?fresh=1` takes a new one, and so does removing or restoring a patrol. */
const snapshots: Map<string, { at: Date; removed: string; track: TrackResults }> = ((
	globalThis as unknown as { __ceremony?: Map<string, { at: Date; removed: string; track: TrackResults }> }
).__ceremony ??= new Map());

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	const classId = event.url.searchParams.get('class');
	// Before the results: one removed in between only makes the next load take a new snapshot.
	const removed = await removalMark(comp.id);
	const res = await getResults(comp);
	const [branding, colors] = await Promise.all([loadBranding(comp), loadTrackColors(comp.id)]);
	const classes = res.tracks.map((t) => ({ id: t.trackId, name: t.name, count: t.rows.length, color: colors[t.trackId] ?? null }));
	if (!classId || !res.tracks.some((t) => t.trackId === classId)) {
		return { comp: { slug: comp.slug, name: comp.name }, branding, classes, ceremony: null };
	}
	const key = `${comp.id}:${classId}`;
	let snap = snapshots.get(key);
	if (!snap || snap.removed !== removed || event.url.searchParams.get('fresh') === '1') {
		snap = { at: new Date(), removed, track: structuredClone(res.tracks.find((t) => t.trackId === classId)!) };
		snapshots.set(key, snap);
	}
	return {
		comp: { slug: comp.slug, name: comp.name },
		branding,
		classes,
		ceremony: {
			classId,
			classColor: colors[classId] ?? null,
			className: snap.track.name,
			takenAt: formatTime(snap.at),
			rows: snap.track.rows.slice(0, 10).map((r) => ({
				number: r.number,
				name: r.name,
				troop: r.troop,
				place: r.place,
				total: r.total,
				tied: r.tied,
				tieNote: r.tieNote,
				scorePoints: r.scorePoints,
				stylePoints: r.stylePoints
			}))
		}
	};
}
