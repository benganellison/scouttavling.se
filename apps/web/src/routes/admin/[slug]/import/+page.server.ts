import { fail } from '@sveltejs/kit';
import { count, eq, inArray } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { lockForNewPatrols, savePatrols } from '#lib/server/patrols.ts';
import { loadPatrols, loadTracks } from '#lib/server/prep.ts';
import { matchAll, parseImportPayload } from './validate.ts';
import { tracksOf } from '#lib/server/queries.ts';

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	const [tracks, patrols, members] = await Promise.all([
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
			.where(eq(schema.patrol.competitionId, comp.id))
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
		}))
	};
}

export const actions = {
	commit: async (event) => {
		const { comp, user } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const form = await event.request.formData();
		const keys = [...form.keys()];
		if (keys.some((k) => k !== 'payload')) return fail(400, { message: 'Okända fält i importen' });
		const parsed = parseImportPayload(String(form.get('payload') ?? ''));
		if (!parsed.ok) return fail(400, { message: parsed.message });
		const { rows, createTracks } = parsed.payload;

		const result = await db.transaction(async (tx) => {
			// Before looking at what exists: the same file imported twice at once must not make every patrol twice.
			await lockForNewPatrols(tx, comp.id);
			const tracks = await tracksOf(comp.id, tx);
			const byName = new Map(tracks.map((t) => [t.name.toLowerCase(), t.id]));
			let sort = Math.max(0, ...tracks.map((t) => t.sort));
			const wanted = new Set(rows.map((r) => r.trackText.toLowerCase()));
			for (const name of new Set(createTracks)) {
				if (byName.has(name.toLowerCase()) || !wanted.has(name.toLowerCase())) continue;
				const [t] = await tx.insert(schema.track).values({ competitionId: comp.id, name, sort: ++sort }).returning();
				byName.set(name.toLowerCase(), t.id);
			}

			const existing = await tx
				.select({ id: schema.patrol.id, name: schema.patrol.name, troop: schema.patrol.troop, contactMemberNo: schema.patrol.contactMemberNo })
				.from(schema.patrol)
				.where(eq(schema.patrol.competitionId, comp.id));
			// Only patrols that existed before this import, each matched at most once (matchAll): a file
			// with two "Vargarna" must not turn into one patrol overwritten by the second row.
			const hits = matchAll(rows, existing);
			const ids = await savePatrols(
				tx,
				comp.id,
				rows.map((r, i) => {
					const { patrolName, trackText, paid, members, ...rest } = r;
					// An update never erases what the file does not say: without a column the field is absent
					// (null for "Betald"), and an empty or unknown class keeps the patrol's class.
					// No members in the row keeps the patrol's too (pages opened before an update can still send an empty list).
					const values = {
						...rest,
						name: patrolName,
						trackId: byName.get(trackText.toLowerCase()),
						paid: paid ?? undefined,
						members: members?.length ? members : undefined
					};
					return { id: hits[i]?.id ?? null, values };
				}),
				{ via: 'import', userId: user.id }
			);
			const updated = hits.filter(Boolean).length;
			const linked = rows.filter((r) => r.contactMemberNo).length;
			const [members] = await tx.select({ n: count() }).from(schema.member).where(inArray(schema.member.patrolId, ids));
			return { imported: ids.length, created: ids.length - updated, updated, linked, members: members.n };
		});
		return { done: result };
	}
};
