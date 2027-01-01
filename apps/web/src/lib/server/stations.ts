/**
 * Writing stations (the organiser's "Kontroller" page): save, create, delete and move, with the
 * paper-code uniqueness check and the score locks. The rules are pure in packages/domain
 * (stations.ts); this module loads the facts and writes in one transaction, with the competition held.
 */
import { asc, count, eq, inArray, sql, type SQL } from 'drizzle-orm';
import {
	CHECKPOINT_ITEM,
	codeInput,
	DEFAULT_ITEM,
	displayOrder,
	normaliseItem,
	scoringChangeLocked,
	stationCodes,
	validateStation,
	type FieldErrors,
	type StationEdit
} from '@scouttavling/domain';
import { schema, type Tx } from './db/index.ts';
import { inCompetition, recordChange, type HeldCompetition } from './inCompetition.ts';
import { patrolsWith } from './patrols.ts';
import { stationsOf, tracksOf } from './queries.ts';

export { CHECKPOINT_ITEM, DEFAULT_ITEM };

async function context({ id, tx }: HeldCompetition) {
	const [days, tracks, stations] = await Promise.all([
		tx.select().from(schema.day).where(eq(schema.day.competitionId, id)).orderBy(asc(schema.day.sort)),
		tracksOf(id, tx),
		stationsOf(id, tx)
	]);
	return { days, tracks, stations };
}

/** Gives every station its position (1, 2, …) in the given order. */
async function renumber(tx: Tx, ordered: { id: string; sort: number }[]) {
	for (const [i, s] of ordered.entries()) {
		if (s.sort !== i + 1)
			await tx
				.update(schema.station)
				.set({ sort: i + 1 })
				.where(eq(schema.station.id, s.id));
	}
}

/**
 * What to add when some of the scores in the way can't be seen, since they are a removed patrol's. They
 * would be deleted with the station, so they are in the way all the same.
 */
async function hiddenScores(tx: Tx, item: SQL): Promise<string> {
	const [{ all, present }] = await tx
		.select({ all: count(), present: sql<number>`(count(*) filter (where ${schema.ofPresentPatrol(schema.score)}))::int` })
		.from(schema.score)
		.where(item);
	return all > present ? ' Det finns poäng för borttagna patruller, se Borttagna under Patruller.' : '';
}

export type SaveResult = { ok: true } | { ok: false; status: 400 | 404; errors: FieldErrors };

/**
 * Saves a station with its score items. Phones go on reporting, except when an item goes or is counted in another way:
 * that depends on there being no scores, also when it is saved. Then it starts again with the competition to itself.
 */
export async function saveStation(competitionId: string, input: StationEdit): Promise<SaveResult> {
	const saved = await inCompetition(competitionId, (c) => save(c, input), { lock: 'edit' });
	if (saved !== 'needs alone') return saved;
	return inCompetition(competitionId, (c) => save(c, input), { lock: 'alone' }) as Promise<SaveResult>;
}

/** 'needs alone': nothing is saved, since it takes the lock `alone`. */
async function save(c: HeldCompetition<'edit'>, input: StationEdit): Promise<SaveResult | 'needs alone'> {
	const { tx, comp } = c;
	const ctx = await context(c);
	const current = ctx.stations.find((s) => s.id === input.id);
	if (!current) return { ok: false, status: 404, errors: { form: 'Kontrollen finns inte längre.' } };
	const errors = validateStation(input, { dayIds: ctx.days.map((d) => d.id), trackIds: ctx.tracks.map((t) => t.id), multiDay: comp.multiDay });

	// Paper codes must stay unique.
	const code = input.customCode.trim().toUpperCase();
	if (!errors.customCode) {
		const codes = stationCodes(
			ctx.stations.map((s) =>
				s.id === input.id
					? codeInput({
							...s,
							dayId: comp.multiDay ? input.dayId : null,
							name: input.name,
							customCode: code || null,
							role: input.role === undefined ? s.role : input.role
						})
					: codeInput(s)
			),
			ctx.days
		);
		const mine = codes.get(input.id);
		const clash = ctx.stations.find((s) => s.id !== input.id && codes.get(s.id) === mine);
		if (clash) errors.customCode = `Koden ${mine} används redan av ${clash.name}.`;
	}

	// Never silently delete registered scores.
	const existingItems = await tx.select().from(schema.scoreItem).where(eq(schema.scoreItem.stationId, input.id));
	const keep = new Set(input.items.map((i) => i.id).filter(Boolean));
	const removed = existingItems.filter((i) => !keep.has(i.id));
	const scoreCount = async (ids: string[]) =>
		ids.length
			? (
					await tx
						.select({ id: schema.score.itemId, n: sql<number>`count(*)::int` })
						.from(schema.score)
						.where(inArray(schema.score.itemId, ids))
						.groupBy(schema.score.itemId)
				).reduce((m, r) => m.set(r.id, r.n), new Map<string, number>())
			: new Map<string, number>();
	const removedScores = await scoreCount(removed.map((r) => r.id));
	if (removedScores.size)
		errors.items = `${removed.map((r) => r.name).join(', ')} har registrerade poäng och kan inte tas bort.${await hiddenScores(
			tx,
			inArray(
				schema.score.itemId,
				removed.map((r) => r.id)
			)
		)}`;
	if (input.items.some((i) => i.id && !existingItems.some((e) => e.id === i.id))) errors.form = 'En del hör inte till den här kontrollen. Ladda om sidan.';

	// Items with scores keep their way of counting (scoringChangeLocked).
	const withScores = await scoreCount(input.items.flatMap((i) => (i.id ? [i.id] : [])));
	const countedAnew = input.items.flatMap((it) => existingItems.find((b) => b.id === it.id && scoringChangeLocked(b, normaliseItem(it))) ?? []);
	const locked = countedAnew.filter((i) => withScores.has(i.id)).map((i) => i.name);
	if (locked.length) {
		errors.items = `${locked.join(', ')} har redan poäng: sättet att räkna (typ, värden, multiplikator eller ett snävare intervall) kan inte ändras nu. Namn, stil och ett större intervall går bra.${await hiddenScores(
			tx,
			inArray(
				schema.score.itemId,
				existingItems.map((e) => e.id)
			)
		)}`;
	}
	if (Object.keys(errors).length) return { ok: false, status: 400, errors };
	if ((removed.length || countedAnew.length) && c.lock !== 'alone') return 'needs alone';

	const dayChanged = comp.multiDay && current.dayId !== input.dayId;
	await tx
		.update(schema.station)
		.set({
			name: input.name.trim(),
			customCode: code || null,
			dayId: comp.multiDay ? input.dayId : null,
			...(input.role !== undefined ? { role: input.role } : {}),
			allTracks: input.allTracks,
			startable: input.startable
		})
		.where(eq(schema.station.id, input.id));
	await tx.delete(schema.stationTrack).where(eq(schema.stationTrack.stationId, input.id));
	if (!input.allTracks && input.trackIds.length) {
		await tx.insert(schema.stationTrack).values([...new Set(input.trackIds)].map((trackId) => ({ stationId: input.id, trackId })));
	}
	if (removed.length)
		await tx.delete(schema.scoreItem).where(
			inArray(
				schema.scoreItem.id,
				removed.map((r) => r.id)
			)
		);
	for (const [i, it] of input.items.entries()) {
		const row = { ...normaliseItem(it), stationId: input.id, sort: i + 1 };
		if (it.id) await tx.update(schema.scoreItem).set(row).where(eq(schema.scoreItem.id, it.id));
		else await tx.insert(schema.scoreItem).values(row);
	}
	if (dayChanged) {
		// Moving to another day: place it last on that day, before its finish station.
		const stations = await stationsOf(comp.id, tx);
		const ordered = displayOrder(stations, ctx.days).filter((s) => s.id !== input.id);
		const moved = stations.find((s) => s.id === input.id)!;
		const sameDay = ordered.filter((s) => s.dayId === input.dayId);
		const mal = moved.role === 'finish' ? undefined : sameDay.find((s) => s.role === 'finish');
		const anchor = mal ?? sameDay.at(-1);
		const at = anchor ? ordered.indexOf(anchor) + (mal ? 0 : 1) : ordered.length;
		ordered.splice(at, 0, moved);
		await renumber(tx, ordered);
	}
	recordChange(c, 'station', input.id);
	return { ok: true };
}

/** A new station ("Ny kontroll", 0–20 with style) on the given day, before that day's finish. */
export const createStation = (competitionId: string, wantedDayId: string): Promise<string> =>
	inCompetition(
		competitionId,
		async (c) => {
			const { tx, comp } = c;
			const ctx = await context(c);
			const dayId = comp.multiDay ? (ctx.days.find((d) => d.id === wantedDayId)?.id ?? ctx.days[0]?.id ?? null) : null;
			const name = 'Ny kontroll';
			const [st] = await tx
				.insert(schema.station)
				.values({ competitionId: c.id, dayId, sort: ctx.stations.length + 1, name })
				.returning();
			await tx.insert(schema.scoreItem).values({ stationId: st.id, sort: 1, name, ...DEFAULT_ITEM });
			const ordered = displayOrder(ctx.stations, ctx.days);
			const mal = ordered.find((s) => s.dayId === dayId && s.role === 'finish');
			const sameDay = ordered.filter((s) => s.dayId === dayId);
			const at = mal ? ordered.indexOf(mal) : sameDay.length ? ordered.indexOf(sameDay.at(-1)!) + 1 : ordered.length;
			ordered.splice(at, 0, st);
			await renumber(tx, ordered);
			recordChange(c, 'station', st.id);
			return st.id;
		},
		{ lock: 'edit' }
	);

/**
 * Deletes a station without scores, where no removed patrol starts. Returns an error message, or null when deleted.
 * Its codes, and the phones that joined with them, go with it, so phones wait.
 */
export const deleteStation = (competitionId: string, id: string): Promise<{ status: 400 | 404; message: string } | null> =>
	inCompetition(
		competitionId,
		async (c) => {
			const { tx } = c;
			const { stations, days } = await context(c);
			const st = stations.find((s) => s.id === id);
			if (!st) return { status: 404, message: 'Kontrollen finns inte.' };
			const [{ n }] = await tx
				.select({ n: count() })
				.from(schema.score)
				.innerJoin(schema.scoreItem, eq(schema.scoreItem.id, schema.score.itemId))
				.where(eq(schema.scoreItem.stationId, id));
			if (n > 0) {
				const items = tx.select({ id: schema.scoreItem.id }).from(schema.scoreItem).where(eq(schema.scoreItem.stationId, id));
				return {
					status: 400,
					message: `${st.name} har ${n} registrerade poäng och kan inte tas bort.${await hiddenScores(tx, inArray(schema.score.itemId, items))}`
				};
			}
			const { removed } = await patrolsWith({ startStationId: id }, tx);
			if (removed)
				return {
					status: 400,
					message: `${removed === 1 ? 'En borttagen patrull' : `${removed} borttagna patruller`} startar vid ${st.name}. Se Borttagna under Patruller.`
				};
			await tx.delete(schema.station).where(eq(schema.station.id, id));
			await renumber(
				tx,
				displayOrder(
					stations.filter((s) => s.id !== id),
					days
				)
			);
			recordChange(c, 'station', id);
			return null;
		},
		{ lock: 'alone' }
	);

/** One step up or down within its day. false when it cannot move that way. */
export const moveStation = (competitionId: string, id: string, dir: -1 | 1): Promise<boolean> =>
	inCompetition(
		competitionId,
		async (c) => {
			const ctx = await context(c);
			const ordered = displayOrder(ctx.stations, ctx.days);
			const i = ordered.findIndex((s) => s.id === id);
			const j = i + dir;
			if (i < 0 || j < 0 || j >= ordered.length || (c.comp.multiDay && ordered[j].dayId !== ordered[i].dayId)) return false;
			[ordered[i], ordered[j]] = [ordered[j], ordered[i]];
			await renumber(c.tx, ordered);
			recordChange(c, 'station', id);
			return true;
		},
		{ lock: 'edit' }
	);
