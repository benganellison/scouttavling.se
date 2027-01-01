import { fail } from '@sveltejs/kit';
import { and, asc, eq, isNotNull, sql } from 'drizzle-orm';
import { codeInput, isCheckpointOnly, stationCodes } from '@scouttavling/domain';
import { db, schema } from '#lib/server/db/index.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { inCompetition, recordChange } from '#lib/server/inCompetition.ts';
import { personalDataLeft } from '#lib/server/anonymise.ts';
import type { PersonalDataLeft } from '#lib/server/personalData.ts';
import { editionYearOf, stripYear } from '#lib/server/series.ts';
import { stationsOf } from '#lib/server/queries.ts';

export async function load(event) {
	const { comp, user, roles } = await requireCompetition(event, event.params.slug);
	const cid = comp.id;
	const [patrols, [{ members }], stations, items, invited, days, tracks] = await Promise.all([
		db
			.select({ id: schema.patrol.id, start: schema.patrol.startStationId, status: schema.patrol.status })
			.from(schema.patrol)
			.where(eq(schema.patrol.competitionId, cid)),
		db
			.select({ members: sql<number>`count(*)::int` })
			.from(schema.member)
			.innerJoin(schema.patrol, eq(schema.patrol.id, schema.member.patrolId))
			.where(eq(schema.patrol.competitionId, cid)),
		stationsOf(cid),
		db
			.select({ stationId: schema.scoreItem.stationId, mode: schema.scoreItem.mode })
			.from(schema.scoreItem)
			.innerJoin(schema.station, eq(schema.station.id, schema.scoreItem.stationId))
			.where(eq(schema.station.competitionId, cid)),
		db
			.selectDistinct({ stationId: schema.invite.stationId })
			.from(schema.invite)
			.where(and(eq(schema.invite.competitionId, cid), eq(schema.invite.lead, false), isNotNull(schema.invite.stationId))),
		db.select().from(schema.day).where(eq(schema.day.competitionId, cid)).orderBy(asc(schema.day.sort)),
		db.select({ name: schema.track.name }).from(schema.track).where(eq(schema.track.competitionId, cid)).orderBy(asc(schema.track.sort))
	]);

	const codes = stationCodes(
		stations.map(codeInput),
		days.map((d) => ({ id: d.id, prefix: d.prefix }))
	);
	const invitedSet = new Set(invited.map((i) => i.stationId));
	const withoutInvite = stations.filter((s) => !invitedSet.has(s.id));
	const itemStations = new Set(items.map((i) => i.stationId));
	const checkpoints = stations.filter((s) => isCheckpointOnly(items.filter((i) => i.stationId === s.id))).length;

	// After the competition: the personal-data reminder and "Skapa <serie> <år+1>".
	// Only owners may remove personal data; organisers see who to ask instead.
	let after: { personalLeft: PersonalDataLeft; nextName: string; nextExists: string | null; isOwner: boolean; ownerNames: string[] } | null = null;
	if (comp.status === 'closed') {
		const year = editionYearOf(comp) + 1;
		const series = comp.seriesId ? (await db.select().from(schema.series).where(eq(schema.series.id, comp.seriesId)).limit(1))[0] : null;
		const [next] = comp.seriesId
			? await db
					.select({ slug: schema.competition.slug })
					.from(schema.competition)
					.where(and(eq(schema.competition.seriesId, comp.seriesId), eq(schema.competition.editionYear, year)))
					.limit(1)
			: [];
		const isOwner = roles.includes('owner');
		const ownerNames = isOwner
			? []
			: (
					await db
						.select({ name: schema.appUser.name })
						.from(schema.competitionMember)
						.innerJoin(schema.appUser, eq(schema.appUser.id, schema.competitionMember.userId))
						.where(and(eq(schema.competitionMember.competitionId, cid), eq(schema.competitionMember.role, 'owner')))
						.orderBy(asc(schema.appUser.name))
				).map((o) => o.name);
		after = {
			personalLeft: comp.anonymisedAt ? { patrols: 0, other: false } : await personalDataLeft(cid),
			nextName: `${series?.name ?? stripYear(comp.name)} ${year}`,
			nextExists: next?.slug ?? null,
			isOwner,
			ownerNames
		};
	}

	return {
		after,
		firstName: user.name.split(/\s+/)[0],
		stats: {
			patrols: patrols.length,
			members,
			stations: stations.length,
			checkpoints,
			stationsWithoutItems: stations.filter((s) => !itemStations.has(s.id)).length,
			withoutInvite: withoutInvite.map((s) => `${codes.get(s.id)} ${s.name}`),
			startAssigned: patrols.filter((p) => p.start).length,
			finished: patrols.filter((p) => p.status === 'finished').length,
			trackNames: tracks.map((t) => t.name)
		}
	};
}

export const actions = {
	status: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const f = await event.request.formData();
		const to = String(f.get('to') ?? '');
		if (!['draft', 'live', 'closed'].includes(to)) return fail(400, { statusError: 'Okänd status' });
		await inCompetition(
			comp.id,
			async (c) => {
				await c.tx
					.update(schema.competition)
					.set({ status: to as 'draft' | 'live' | 'closed' })
					.where(eq(schema.competition.id, c.id));
				recordChange(c, 'competition', c.id);
			},
			{ lock: 'edit' }
		);
		return { statusChanged: to };
	}
};
