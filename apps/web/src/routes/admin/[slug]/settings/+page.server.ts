import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { asc, eq, sql } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.ts';
import { requireCompetition } from '#lib/server/auth.ts';
import { inCompetition, recordChange, unlessArchived, type HeldCompetition } from '#lib/server/inCompetition.ts';
import type { Right } from '#lib/server/right.ts';
import { ASSET_KINDS, removeImage, uploadImage } from '#lib/server/assets.ts';
import { MAX_BYTES } from '#lib/server/imageValidate.ts';
import { parseHex } from '#lib/brand/colors.ts';
import type { AssetKind } from '#lib/brand/branding.ts';
import { patrolsWith } from '#lib/server/patrols.ts';
import { listMembers, type OwnershipActor } from '#lib/server/ownership.ts';
import { memberAction, type MemberAction } from '#lib/server/memberActions.ts';
import { listAudit } from '#lib/server/audit.ts';
import { accessNotices } from '#lib/server/siteAdmin.ts';
import { tracksOf } from '#lib/server/queries.ts';
import { ownerChoices, ownerKey, ownerName } from '#lib/server/owningOrganisation.ts';
import { ownerFromSettings, saveOwner } from '#lib/server/changeOwningOrganisation.ts';
import * as v from 'valibot';
import { checkbox, checkField, formInput, isoDate, optionalInt, optionalIsoDate, parseForm, requiredText, text } from '#lib/server/forms.ts';

const EDIT = ['owner', 'organiser'] as const;

const BasicsSchema = v.object({
	name: requiredText(2, 80, 'Namnet ska vara 2–80 tecken.'),
	location: text(120),
	hqPhone: text(30, 'Telefonnumret är för långt.'),
	date: text(10),
	styleEnabled: checkbox,
	publicResults: checkbox,
	stationResultsLive: checkbox
});

const RegistrationSchema = v.pipe(
	v.object({
		registrationOpen: checkbox,
		registrationOpensOn: optionalIsoDate(),
		registrationClosesOn: optionalIsoDate(),
		maxPatrols: v.pipe(
			optionalInt(/^\d{1,4}$/, 'Skriv ett antal (1–9999) eller lämna tomt.'),
			v.check((n) => n === null || n >= 1, 'Skriv ett antal (1–9999) eller lämna tomt.')
		),
		// "120 kr" and "1 200" are fine: spaces and "kr" are dropped before the check.
		feePerPatrol: v.pipe(
			v.optional(v.string(), ''),
			v.transform((s) => s.trim().replace(/\s|kr$/gi, '')),
			v.check((s) => s === '' || /^\d{1,6}$/.test(s), 'Skriv ett belopp i hela kronor (0–999999) eller lämna tomt.'),
			v.transform((s) => (s === '' ? null : Number(s)))
		),
		infoText: text(4000),
		confirmationText: text(1000),
		followEnabled: checkbox,
		followShowScores: checkbox
	}),
	v.forward(
		v.partialCheck(
			[['registrationOpensOn'], ['registrationClosesOn']],
			(d) => !d.registrationOpensOn || !d.registrationClosesOn || d.registrationOpensOn <= d.registrationClosesOn,
			'Sista dagen kan inte vara före första dagen.'
		),
		['registrationClosesOn']
	)
);

const dayName = requiredText(1, 30, 'Namn: 1–30 tecken.');
const dayPrefix = v.pipe(v.string(), v.regex(/^[A-ZÅÄÖ]{1,3}$/, 'Prefix: 1–3 bokstäver.'));
const trackName = requiredText(1, 40, 'Namn: 1–40 tecken.');
const WEEKDAYS = ['Söndag', 'Måndag', 'Tisdag', 'Onsdag', 'Torsdag', 'Fredag', 'Lördag'];
type Errors = Record<string, string>;

/** The reason of a refusal, in the section's form, which keeps what was typed. */
const archivedIn = (section: string, field: string) => (text: string) => fail(409, { section, errors: { [field]: text } as Errors });

/**
 * Saves a section with `change`, which gets the competition as it is now and answers with errors (and has then saved
 * nothing) when it doesn't allow what was asked. One at a time. `field`: where the form shows why it was refused.
 */
const saveSection = (
	right: Right,
	section: string,
	change: (c: HeldCompetition<'edit'>) => Promise<Errors | void>,
	field = 'form',
	lock: 'edit' | 'alone' = 'edit'
) =>
	unlessArchived(
		() =>
			inCompetition(
				right,
				async (c) => {
					const errors = await change(c);
					if (errors) return fail(400, { section, errors });
					recordChange(c, 'competition', c.id);
					return { section, ok: true };
				},
				{ lock }
			),
		archivedIn(section, field)
	);
const daysOf = (c: HeldCompetition) => c.tx.select().from(schema.day).where(eq(schema.day.competitionId, c.id)).orderBy(asc(schema.day.sort));

export async function load(event) {
	const { comp, user, roles } = await requireCompetition(event, event.params.slug);
	const isOwner = roles.includes('owner');
	const [members, owners, trackUse, dayUse, audit, notices] = await Promise.all([
		listMembers({ kind: 'competition', id: comp.id }),
		isOwner ? ownerChoices(db, user.id, comp) : [],
		db
			.select({ trackId: schema.patrol.trackId, n: sql<number>`count(*)::int` })
			.from(schema.patrol)
			.where(eq(schema.patrol.competitionId, comp.id))
			.groupBy(schema.patrol.trackId),
		db
			.select({ dayId: schema.station.dayId, n: sql<number>`count(*)::int` })
			.from(schema.station)
			.where(eq(schema.station.competitionId, comp.id))
			.groupBy(schema.station.dayId),
		// Owners see this competition's audit entries (read-only) and site-admin access notices.
		isOwner ? listAudit({ competitionOrSeries: { competitionId: comp.id, seriesId: null }, limit: 50 }) : [],
		isOwner ? accessNotices(comp.id) : []
	]);
	return {
		audit,
		notices,
		owners,
		owner: ownerKey(comp),
		ownerName: ownerName(comp),
		members,
		trackPatrols: Object.fromEntries(trackUse.filter((t) => t.trackId).map((t) => [t.trackId!, t.n])) as Record<string, number>,
		dayStations: Object.fromEntries(dayUse.filter((d) => d.dayId).map((d) => [d.dayId!, d.n])) as Record<string, number>
	};
}

export const actions = {
	basics: async (event) => {
		const { comp, user, right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const input = formInput(await event.request.formData());
		const r = parseForm(BasicsSchema, input);
		const errors: Errors = r.ok ? {} : r.errors;
		const sent = (field: 'owner' | 'ownerWhenLoaded') => (input[field] === undefined ? undefined : String(input[field]).trim());
		if (!comp.multiDay) {
			const bad = checkField(isoDate(), input.date);
			if (bad) errors.date = bad;
		}
		return saveSection(right, 'basics', async (c) => {
			// Checked even when another field is wrong, so every error shows at once.
			const choice = await ownerFromSettings(c, user.id, sent('owner'), sent('ownerWhenLoaded'));
			if ('error' in choice) errors.owner = choice.error;
			if (!r.ok || 'error' in choice || Object.keys(errors).length) return errors;
			const d = r.data;
			await c.tx
				.update(schema.competition)
				.set({
					name: d.name,
					location: d.location || null,
					hqPhone: d.hqPhone || null,
					styleEnabled: d.styleEnabled,
					publicResults: d.publicResults,
					stationResultsLive: d.stationResultsLive,
					...(comp.multiDay ? {} : { startDate: d.date, endDate: d.date })
				})
				.where(eq(schema.competition.id, c.id));
			if (choice.owner) await saveOwner(c, { kind: 'user', userId: user.id }, choice.owner);
		});
	},

	registration: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const r = parseForm(RegistrationSchema, formInput(await event.request.formData()));
		if (!r.ok) return fail(400, { section: 'registration', errors: r.errors });
		const d = r.data;
		return saveSection(right, 'registration', async (c) => {
			await c.tx
				.update(schema.competition)
				.set({
					registrationOpen: d.registrationOpen,
					registrationOpensOn: d.registrationOpensOn || null,
					registrationClosesOn: d.registrationClosesOn || null,
					maxPatrols: d.maxPatrols,
					feePerPatrol: d.feePerPatrol,
					infoText: d.infoText || null,
					confirmationText: d.confirmationText || null,
					followEnabled: d.followEnabled,
					followShowScores: d.followShowScores
				})
				.where(eq(schema.competition.id, c.id));
		});
	},

	days: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		return saveSection(
			right,
			'days',
			async (c) => {
				const errors: Errors = {};
				const next = (await daysOf(c)).map((d) => ({
					id: d.id,
					name: String(f.get(`name_${d.id}`) ?? d.name).trim(),
					prefix: String(f.get(`prefix_${d.id}`) ?? d.prefix)
						.trim()
						.toUpperCase(),
					date: String(f.get(`date_${d.id}`) ?? d.date).trim()
				}));
				const prefixes = new Set<string>();
				const dates = new Set<string>();
				for (const d of next) {
					const badName = checkField(dayName, d.name);
					const badPrefix = checkField(dayPrefix, d.prefix);
					const badDate = checkField(isoDate(), d.date);
					if (badName) errors[`name_${d.id}`] = badName;
					if (badPrefix) errors[`prefix_${d.id}`] = badPrefix;
					else if (prefixes.has(d.prefix)) errors[`prefix_${d.id}`] = 'Prefixet används redan.';
					if (badDate) errors[`date_${d.id}`] = badDate;
					else if (dates.has(d.date)) errors[`date_${d.id}`] = 'Två dagar har samma datum.';
					prefixes.add(d.prefix);
					dates.add(d.date);
				}
				if (Object.keys(errors).length) return errors;
				const sorted = [...next].sort((a, b) => a.date.localeCompare(b.date));
				for (const [i, d] of sorted.entries()) {
					await c.tx
						.update(schema.day)
						.set({ name: d.name, prefix: d.prefix, date: d.date, sort: i + 1 })
						.where(eq(schema.day.id, d.id));
				}
				await c.tx
					.update(schema.competition)
					.set({ startDate: sorted[0].date, endDate: sorted.at(-1)!.date })
					.where(eq(schema.competition.id, c.id));
			},
			'days'
		);
	},

	addDay: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		return saveSection(
			right,
			'days',
			async (c) => {
				if (!c.comp.multiDay) return { days: 'Tävlingen är på en dag.' };
				const days = await daysOf(c);
				if (days.length >= 14) return { days: 'Högst 14 dagar.' };
				const d = new Date(`${days.at(-1)?.date ?? c.comp.endDate}T12:00:00Z`);
				d.setUTCDate(d.getUTCDate() + 1);
				const date = d.toISOString().slice(0, 10);
				const name = WEEKDAYS[d.getUTCDay()];
				const used = new Set(days.map((x) => x.prefix));
				const prefix =
					[name[0], name.slice(0, 2), `${name[0]}${days.length + 1}`].map((p) => p.toUpperCase()).find((p) => !used.has(p) && /^[A-ZÅÄÖ]{1,3}$/.test(p)) ?? 'X';
				await c.tx.insert(schema.day).values({ competitionId: c.id, date, name, prefix, sort: days.length + 1 });
				await c.tx.update(schema.competition).set({ endDate: date }).where(eq(schema.competition.id, c.id));
			},
			'days'
		);
	},

	removeDay: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		const id = String(f.get('id') ?? '');
		return saveSection(
			right,
			'days',
			async (c) => {
				const days = await daysOf(c);
				if (days.length <= 2) return { days: 'En flerdagarstävling behöver minst två dagar.' };
				if (!days.some((d) => d.id === id)) return { days: 'Dagen finns inte.' };
				const n = await c.tx.$count(schema.station, eq(schema.station.dayId, id));
				if (n > 0) return { days: `Dagen har ${n} kontroller. Flytta eller ta bort dem först.` };
				const rest = days.filter((d) => d.id !== id);
				await c.tx.delete(schema.day).where(eq(schema.day.id, id));
				for (const [i, d] of rest.entries())
					await c.tx
						.update(schema.day)
						.set({ sort: i + 1 })
						.where(eq(schema.day.id, d.id));
				await c.tx
					.update(schema.competition)
					.set({ startDate: rest[0].date, endDate: rest.at(-1)!.date })
					.where(eq(schema.competition.id, c.id));
			},
			'days'
		);
	},

	tracks: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		return saveSection(
			right,
			'tracks',
			async (c) => {
				const tracks = await tracksOf(c.id, c.tx);
				const errors: Errors = {};
				const renamed = tracks.map((t) => {
					const raw = f.get(`color_${t.id}`);
					const colorText = raw === null ? (t.color ?? '') : String(raw).trim();
					const color = parseHex(colorText);
					if (colorText && !color) errors[`track_${t.id}`] = 'Färgen ska vara en hexkod, t.ex. #003660.';
					return { id: t.id, name: String(f.get(`track_${t.id}`) ?? t.name).trim(), color };
				});
				const added = String(f.get('newTrack') ?? '').trim();
				const names = new Set<string>();
				for (const t of renamed) {
					if (errors[`track_${t.id}`]) continue;
					const bad = checkField(trackName, t.name);
					if (bad) errors[`track_${t.id}`] = bad;
					else if (names.has(t.name.toLowerCase())) errors[`track_${t.id}`] = 'Två klasser har samma namn.';
					names.add(t.name.toLowerCase());
				}
				if (added && (added.length > 40 || names.has(added.toLowerCase()))) errors.newTrack = added.length > 40 ? 'Högst 40 tecken.' : 'Klassen finns redan.';
				if (Object.keys(errors).length) return errors;
				for (const t of renamed) await c.tx.update(schema.track).set({ name: t.name, color: t.color }).where(eq(schema.track.id, t.id));
				if (added) await c.tx.insert(schema.track).values({ competitionId: c.id, name: added, sort: tracks.length + 1 });
			},
			'tracks'
		);
	},

	removeTrack: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		const id = String(f.get('id') ?? '');
		return saveSection(
			right,
			'tracks',
			async (c) => {
				const t = (await tracksOf(c.id, c.tx)).find((t) => t.id === id);
				if (!t) return { tracks: 'Klassen finns inte.' };
				const { present, removed } = await patrolsWith({ trackId: id }, c.tx);
				if (present)
					return {
						tracks: `${t.name} har ${present} ${present === 1 ? 'patrull' : 'patruller'}. Flytta ${present === 1 ? 'den' : 'dem'} till en annan klass först.`
					};
				if (removed)
					return { tracks: `${t.name} används av ${removed === 1 ? 'en borttagen patrull' : `${removed} borttagna patruller`}. Se Borttagna under Patruller.` };
				await c.tx.delete(schema.track).where(eq(schema.track.id, id));
			},
			'tracks',
			// Depends on there being no patrols in the class.
			'alone'
		);
	},

	/** Utseende: the event's accent colour ("" = Scouterna base). */
	appearance: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		const text = String(f.get('accentColor') ?? '').trim();
		const accent = parseHex(text);
		const fitRaw = String(f.get('coverFit') ?? '');
		const coverFit = fitRaw === 'contain' || fitRaw === 'cover' ? fitRaw : null;
		if (text && !accent) return fail(400, { section: 'appearance', errors: { accentColor: 'Skriv en hexkod, t.ex. #003660, eller välj en färg.' } as Errors });
		return saveSection(right, 'appearance', async (c) => {
			await c.tx.update(schema.competition).set({ accentColor: accent, coverFit }).where(eq(schema.competition.id, c.id));
		});
	},

	/** Upload or replace an event logo, organiser logo or cover (PNG/JPEG/WebP ≤ 2 MB, checked by content). */
	upload: async (event) => {
		const { user, right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		const kind = String(f.get('kind') ?? '') as AssetKind;
		if (!ASSET_KINDS.includes(kind)) return fail(400, { section: 'appearance', errors: { upload: 'Okänd bildtyp.' } as Errors });
		const file = f.get('file');
		if (!(file instanceof File) || file.size === 0) return fail(400, { section: 'appearance', errors: { [kind]: 'Välj en bild först.' } as Errors });
		if (file.size > MAX_BYTES)
			return fail(400, { section: 'appearance', errors: { [kind]: 'Bilden är större än 2 MB. Förminska den och försök igen.' } as Errors });
		const image = new Uint8Array(await file.arrayBuffer());
		return unlessArchived(
			async () => {
				const r = await uploadImage(right, kind, image, user.id);
				if (!r.ok) return fail(400, { section: 'appearance', errors: { [kind]: r.reason } as Errors });
				return { section: 'appearance', ok: true, uploaded: kind };
			},
			archivedIn('appearance', 'form')
		);
	},

	removeImage: async (event) => {
		const { right } = await requireCompetition(event, event.params.slug, [...EDIT]);
		const f = await event.request.formData();
		const kind = String(f.get('kind') ?? '') as AssetKind;
		if (!ASSET_KINDS.includes(kind)) return fail(400, { section: 'appearance', errors: { upload: 'Okänd bildtyp.' } as Errors });
		return unlessArchived(
			async () => {
				await removeImage(right, kind);
				return { section: 'appearance', ok: true };
			},
			archivedIn('appearance', 'form')
		);
	},

	memberAdd: (event) => members(event, 'add'),
	memberRole: (event) => members(event, 'role'),
	memberRemove: (event) => members(event, 'remove'),
	memberTransfer: (event) => members(event, 'transfer'),
	memberLeave: async (event) => {
		const r = await members(event, 'leave');
		if (r && 'left' in r && r.left) redirect(303, '/admin');
		return r;
	}
};

/** "Ägare och arrangörer": every check (owner-only changes, ≥ 1 owner) is in #lib/server/ownership.ts. */
async function members(event: RequestEvent<{ slug: string }>, kind: MemberAction) {
	const { comp, user, access } = await requireCompetition(event, event.params.slug, [...EDIT]);
	const f = await event.request.formData();
	const actor: OwnershipActor = access
		? { kind: 'site_admin', userId: user.id, reason: access.reason, access: { id: access.id, role: 'organiser' } }
		: { kind: 'user', userId: user.id };
	const list = await listMembers({ kind: 'competition', id: comp.id });
	return memberAction(kind, f, { kind: 'competition', id: comp.id }, actor, new Map(list.map((m) => [m.userId, m.name])));
}
