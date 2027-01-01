import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { asc, eq, inArray } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.ts';
import { ASSET_KINDS, changeLook, loadSeriesBranding, removeImage, uploadImage } from '#lib/server/assets.ts';
import { inEditions } from '#lib/server/inCompetition.ts';
import { editionYearOf, editionsOf, patrolCounts, requireSeries } from '#lib/server/series.ts';
import { MAX_BYTES } from '#lib/server/imageValidate.ts';
import { namedTrackColor, parseHex } from '#lib/brand/colors.ts';
import type { AssetKind } from '#lib/brand/branding.ts';
import { listMembers } from '#lib/server/ownership.ts';
import { memberAction, type MemberAction } from '#lib/server/memberActions.ts';
import { listAudit } from '#lib/server/audit.ts';

type Errors = Record<string, string>;

/** Organiser view of a series: its editions, shared branding, class colours and the public archive. */
export async function load(event) {
	const { user, series, seriesRole } = await requireSeries(event, event.params.slug);
	const editions = await editionsOf(series.id);
	const [counts, branding, tracks, members, audit] = await Promise.all([
		patrolCounts(editions.map((e) => e.id)),
		loadSeriesBranding(series),
		editions.length
			? db
					.select({ name: schema.track.name, sort: schema.track.sort })
					.from(schema.track)
					.where(
						inArray(
							schema.track.competitionId,
							editions.map((e) => e.id)
						)
					)
					.orderBy(asc(schema.track.sort))
			: [],
		listMembers({ kind: 'series', id: series.id }),
		seriesRole === 'owner' ? listAudit({ seriesId: series.id, limit: 50 }) : []
	]);
	const classNames = [...new Set([...tracks.map((t) => t.name), ...Object.keys(series.classColors)])];
	const latest = editions[0] ?? null;
	const nextYear = latest ? editionYearOf(latest) + 1 : null;
	return {
		user: { id: user.id, name: user.name, siteAdmin: user.siteAdmin },
		series,
		members,
		seriesRole,
		audit,
		branding,
		editions: editions.map((e) => ({
			slug: e.slug,
			name: e.name,
			year: editionYearOf(e),
			startDate: e.startDate,
			endDate: e.endDate,
			status: e.status,
			location: e.location,
			patrols: counts.get(e.id) ?? 0,
			archivePublic: e.archivePublic,
			anonymised: !!e.anonymisedAt,
			publicResults: e.publicResults
		})),
		classes: classNames.map((name) => ({ name, color: series.classColors[name] ?? null, fallback: namedTrackColor(name) })),
		next: latest && nextYear ? { from: latest.slug, name: `${series.name} ${nextYear}` } : null
	};
}

/** "Ägare och arrangörer" of the series; checks in #lib/server/ownership.ts. */
async function members(event: RequestEvent<{ slug: string }>, kind: MemberAction) {
	const { user, series } = await requireSeries(event, event.params.slug);
	const list = await listMembers({ kind: 'series', id: series.id });
	return memberAction(
		kind,
		await event.request.formData(),
		{ kind: 'series', id: series.id },
		{ kind: 'user', userId: user.id },
		new Map(list.map((m) => [m.userId, m.name]))
	);
}

export const actions = {
	memberAdd: (event) => members(event, 'add'),
	memberRole: (event) => members(event, 'role'),
	memberRemove: (event) => members(event, 'remove'),
	memberTransfer: (event) => members(event, 'transfer'),
	memberLeave: async (event) => {
		const r = await members(event, 'leave');
		if (r && 'left' in r && r.left) redirect(303, '/admin');
		return r;
	},
	appearance: async (event) => {
		const { series, right } = await requireSeries(event, event.params.slug);
		const f = await event.request.formData();
		const text = String(f.get('accentColor') ?? '').trim();
		const accent = parseHex(text);
		const fitRaw = String(f.get('coverFit') ?? '');
		const coverFit = fitRaw === 'contain' || fitRaw === 'cover' ? fitRaw : null;
		if (text && !accent) return fail(400, { section: 'appearance', errors: { accentColor: 'Skriv en hexkod, t.ex. #003660, eller välj en färg.' } as Errors });
		await changeLook(right, (tx) => tx.update(schema.series).set({ accentColor: accent, coverFit }).where(eq(schema.series.id, series.id)));
		return { section: 'appearance', ok: true };
	},

	upload: async (event) => {
		const { user, right } = await requireSeries(event, event.params.slug);
		const f = await event.request.formData();
		const kind = String(f.get('kind') ?? '') as AssetKind;
		if (!ASSET_KINDS.includes(kind)) return fail(400, { section: 'appearance', errors: { upload: 'Okänd bildtyp.' } as Errors });
		const file = f.get('file');
		if (!(file instanceof File) || file.size === 0) return fail(400, { section: 'appearance', errors: { [kind]: 'Välj en bild först.' } as Errors });
		if (file.size > MAX_BYTES)
			return fail(400, { section: 'appearance', errors: { [kind]: 'Bilden är större än 2 MB. Förminska den och försök igen.' } as Errors });
		const r = await uploadImage(right, kind, new Uint8Array(await file.arrayBuffer()), user.id);
		if (!r.ok) return fail(400, { section: 'appearance', errors: { [kind]: r.reason } as Errors });
		return { section: 'appearance', ok: true, uploaded: kind };
	},

	removeImage: async (event) => {
		const { right } = await requireSeries(event, event.params.slug);
		const kind = String((await event.request.formData()).get('kind') ?? '') as AssetKind;
		if (!ASSET_KINDS.includes(kind)) return fail(400, { section: 'appearance', errors: { upload: 'Okänd bildtyp.' } as Errors });
		await removeImage(right, kind);
		return { section: 'appearance', ok: true };
	},

	/** Class colour template: class name → colour, used by editions whose class has no own colour. */
	classColors: async (event) => {
		const { series, right } = await requireSeries(event, event.params.slug);
		const f = await event.request.formData();
		const names = f.getAll('class').map(String);
		const out: Record<string, string> = {};
		const errors: Errors = {};
		for (const name of names) {
			const raw = String(f.get(`color_${name}`) ?? '').trim();
			if (!raw) continue;
			const hex = parseHex(raw);
			if (!hex) errors[`color_${name}`] = 'Ogiltig färg.';
			else out[name] = hex;
		}
		if (Object.keys(errors).length) return fail(400, { section: 'classes', errors });
		await changeLook(right, (tx) => tx.update(schema.series).set({ classColors: out }).where(eq(schema.series.id, series.id)));
		return { section: 'classes', ok: true };
	},

	/** Show or hide one year under "Tidigare år" on the public series page. */
	archive: async (event) => {
		const { right } = await requireSeries(event, event.params.slug);
		const f = await event.request.formData();
		const slug = String(f.get('edition') ?? '');
		const show = f.get('show') === '1';
		const found = await inEditions(
			right,
			async (_, editions) => {
				const edition = editions.find((c) => c.comp.slug === slug);
				if (edition) await edition.tx.update(schema.competition).set({ archivePublic: show }).where(eq(schema.competition.id, edition.id));
				return !!edition;
			},
			{ lock: 'edit' }
		);
		if (!found) return fail(404, { section: 'editions', errors: { editions: 'Året finns inte i serien.' } as Errors });
		return { section: 'editions', ok: true };
	}
};
