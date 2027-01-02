import { fail } from '@sveltejs/kit';
import { takesSpot } from '@scouttavling/domain';
import { count, eq, inArray } from 'drizzle-orm';
import { forgetConflictAcks } from '#lib/server/alarmAcks.ts';
import { requireCompetition, type CompetitionRole } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { inCompetition, unlessArchived, type HeldCompetition } from '#lib/server/inCompetition.ts';
import { PatrolGone, removedIn, savePatrols, spotCount } from '#lib/server/patrols.ts';
import { loadPatrols, loadTracks } from '#lib/server/prep.ts';
import { matchRows, parseImportPayload, stillAsReviewed } from './validate.ts';
import { tracksOf } from '#lib/server/queries.ts';

const MAY_IMPORT: CompetitionRole[] = ['owner', 'organiser'];
/** What was reviewed can't be done any more. The page then reads the patrols again (`changed`). */
const changed = () =>
	fail(409, { changed: true, message: 'Patrullerna har ändrats sedan du granskade filen. Ingenting har importerats. Granska raderna igen.' });

/** Removed patrols, latest first, with only what finds them and tells them apart. */
const removedPatrols = async (competitionId: string) =>
	(await removedIn(competitionId)).patrols.map((p) => ({
		id: p.id,
		number: p.number,
		name: p.name,
		troop: p.troop,
		contactMemberNo: p.contactMemberNo,
		takesSpot: takesSpot(p.status)
	}));

export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const mayImport = roles.some((r) => MAY_IMPORT.includes(r));
	const [tracks, patrols, members, removed, taken] = await Promise.all([
		loadTracks(comp.id),
		loadPatrols(comp.id),
		db
			.select({
				patrolId: schema.member.patrolId,
				firstName: schema.member.firstName,
				lastName: schema.member.lastName,
				troopText: schema.member.troopText,
				isLeader: schema.member.isLeader
			})
			.from(schema.member)
			.innerJoin(schema.patrol, eq(schema.patrol.id, schema.member.patrolId))
			.where(eq(schema.patrol.competitionId, comp.id)),
		mayImport ? removedPatrols(comp.id) : [],
		spotCount(comp.id)
	]);
	const membersOf = Map.groupBy(members, (m) => m.patrolId);
	return {
		competition: { slug: comp.slug, name: comp.name },
		tracks: tracks.map((t) => ({ id: t.id, name: t.name })),
		// Only what the browser needs to label rows as "Ny" / "Uppdateras" and to say who will be patrol leader.
		existing: patrols.map((p) => ({
			id: p.id,
			name: p.name,
			troop: p.troop,
			contactMemberNo: p.contactMemberNo,
			contactIsLeader: p.contactIsLeader,
			members: (membersOf.get(p.id) ?? []).map(({ patrolId: _, ...m }) => m)
		})),
		removed,
		spots: { max: comp.maxPatrols, taken }
	};
}

export const actions = {
	commit: async (event) => {
		const { comp, user, right } = await requireCompetition(event, event.params.slug, MAY_IMPORT);
		const form = await event.request.formData();
		const keys = [...form.keys()];
		if (keys.some((k) => k !== 'payload')) return fail(400, { message: 'Okända fält i importen' });
		const parsed = parseImportPayload(String(form.get('payload') ?? ''));
		if (!parsed.ok) return fail(400, { message: parsed.message });
		const { rows, createTracks } = parsed.payload;

		// One at a time (`edit`): the same file imported twice at once must not make every patrol twice. Restoring and
		// permanent deletion wait for it too.
		const commit = async (c: HeldCompetition<'edit'>) => {
			const { tx, comp } = c;
			const existing = await tx
				.select({ id: schema.patrol.id, name: schema.patrol.name, troop: schema.patrol.troop, contactMemberNo: schema.patrol.contactMemberNo })
				.from(schema.patrol)
				.where(eq(schema.patrol.competitionId, comp.id));
			// Only patrols that existed before this import, each matched at most once (matchRows): a file
			// with two "Vargarna" must not turn into one patrol overwritten by the second row.
			const removed = (await removedIn(comp.id, { q: tx })).patrols;
			const matches = matchRows(rows, existing, removed);
			if (!rows.every((r, i) => stillAsReviewed(r, matches[i]))) return null;
			const saved = rows.flatMap((row, i) => (row.action === 'skip' ? [] : [{ row, match: matches[i] }]));

			const tracks = await tracksOf(comp.id, tx);
			const byName = new Map(tracks.map((t) => [t.name.toLowerCase(), t.id]));
			let sort = Math.max(0, ...tracks.map((t) => t.sort));
			const wanted = new Set(saved.map(({ row }) => row.trackText.toLowerCase()));
			for (const name of new Set(createTracks)) {
				if (byName.has(name.toLowerCase()) || !wanted.has(name.toLowerCase())) continue;
				const [t] = await tx.insert(schema.track).values({ competitionId: comp.id, name, sort: ++sort }).returning();
				byName.set(name.toLowerCase(), t.id);
			}

			const { ids, membersRemoved } = saved.length
				? await savePatrols(
						c,
						saved.map(({ row, match }) => {
							const { patrolName, trackText, paid, members, action: _, patrolId: __, ...rest } = row;
							// An update never erases what the file does not say: without a column the field is absent
							// (null for "Betald"), and an empty or unknown class keeps the patrol's class.
							// No members in the row, or an empty list, keeps the patrol's too.
							const values = {
								...rest,
								name: patrolName,
								trackId: byName.get(trackText.toLowerCase()),
								paid: paid ?? undefined,
								members: members?.length ? members : undefined
							};
							return match.removed ? { id: match.removed.id, restore: true, values } : { id: match.present?.id ?? null, values };
						}),
						{ via: 'import', userId: user.id }
					)
				: { ids: [], membersRemoved: 0 };
			const updated = saved.filter(({ match }) => match.present).length;
			const back = saved.flatMap(({ match }) => match.removed ?? []);
			const [members] = await tx.select({ n: count() }).from(schema.member).where(inArray(schema.member.patrolId, ids));
			return {
				imported: ids.length,
				created: ids.length - updated - back.length,
				updated,
				restored: back.length,
				skipped: rows.length - saved.length,
				linked: saved.filter(({ row }) => row.contactMemberNo).length,
				members: members.n,
				membersRemoved,
				overFull: comp.maxPatrols !== null && back.some((p) => takesSpot(p.status)) && (await spotCount(comp.id, tx)) > comp.maxPatrols
			};
		};
		try {
			const done = await unlessArchived(
				() => inCompetition(right, commit, { lock: 'edit' }),
				(message) => fail(409, { message })
			);
			if (done && 'status' in done) return done;
			if (done?.restored) forgetConflictAcks(comp.id);
			return done ? { done } : changed();
		} catch (e) {
			// Removing doesn't wait for the lock above: a patrol can go between the matching and the saving.
			if (e instanceof PatrolGone) return changed();
			throw e;
		}
	}
};
