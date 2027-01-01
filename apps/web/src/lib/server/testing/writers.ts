/**
 * The table of writers: everything that changes something in a competition, each run before, during and after the
 * personal-data removal. A test file gives its own rows and calls `testWriters`. Uses the database: import it the
 * way the test imports `db`.
 */
import { randomBytes } from 'node:crypto';
import { eq, inArray } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { anonymiseCompetition, personalDataLeft } from '../anonymise.ts';
import { db, schema, type CompRow } from '../db/index.ts';
import { ARCHIVED, inCompetition } from '../inCompetition.ts';
import { createPatrol, removePatrol } from '../patrols.ts';
import { withoutAccount } from '../right.ts';
import { computeResults, loadResultsInput } from '../results.ts';
import { holding, inTurn } from './atOnce.ts';
import { whereStored } from './whereStored.ts';

/** A live competition open for registration, with two patrols (101 and 102) and a removed one (103). All invented. */
export interface World {
	comp: CompRow;
	/** Users: `owner` owns the competition, `organiser` is one, and `other` has nothing to do with it. */
	owner: string;
	organiser: string;
	other: string;
	/** A class. */
	trackId: string;
	/** Two stations, each with one score item (0–20 points). */
	stations: string[];
	items: string[];
	patrols: { id: string; number: number }[];
	removed: { id: string; number: number };
	/** Put this in every text a writer sends that is about a person: it is searched for in the whole database afterwards. */
	mark: string;
}

const made = { comps: [] as string[], users: [] as string[] };

export async function newWorld(): Promise<World> {
	const run = randomBytes(5).toString('hex');
	const users = await db
		.insert(schema.appUser)
		.values(['Ägare', 'Arrangör', 'Annan'].map((name) => ({ memberNo: `t-w-${run}-${name}`, name: `${name} Påhittad` })))
		.returning();
	const [owner, organiser, other] = users.map((u) => u.id);
	made.users.push(owner, organiser, other);
	const [comp] = await db
		.insert(schema.competition)
		.values({
			slug: `writers-${run}`,
			name: 'Skrivtest',
			startDate: '2099-05-15',
			endDate: '2099-05-15',
			status: 'live',
			registrationOpen: true,
			patrolCodeKey: 'k',
			ownerGroupKind: 'kar',
			ownerGroupNo: '1',
			ownerGroupName: 'Påhittade kåren'
		})
		.returning();
	made.comps.push(comp.id);
	await db.insert(schema.competitionMember).values([
		{ competitionId: comp.id, userId: owner, role: 'owner' },
		{ competitionId: comp.id, userId: organiser, role: 'organiser' }
	]);
	const [track] = await db.insert(schema.track).values({ competitionId: comp.id, name: 'Spårare', sort: 1 }).returning();
	const stations: string[] = [];
	const items: string[] = [];
	for (const [i, name] of ['Knopar', 'Eld'].entries()) {
		const [station] = await db
			.insert(schema.station)
			.values({ competitionId: comp.id, sort: i + 1, name })
			.returning();
		const [item] = await db
			.insert(schema.scoreItem)
			.values({ stationId: station.id, sort: 1, name, mode: 'RANGE', min: 0, max: 20, styleEnabled: false })
			.returning();
		stations.push(station.id);
		items.push(item.id);
	}
	const by = { via: 'organiser' as const, userId: organiser };
	const member = { firstName: 'Alva', lastName: 'Påhittad', isLeader: true };
	const patrols = await inCompetition(
		withoutAccount(comp.id),
		async (c) => {
			const all = [];
			for (const name of ['Ett', 'Två', 'Borta']) all.push(await createPatrol(c, { name, trackId: track.id, members: [member] }, by));
			await removePatrol(c, all[2].id, by);
			return all;
		},
		{ lock: 'edit' }
	);
	// Letters only: names with many digits are refused.
	const mark = `zebra${run.replace(/\d/g, (d) => 'ghijklmnop'[Number(d)])}x`;
	return { comp, owner, organiser, other, trackId: track.id, stations, items, patrols: patrols.slice(0, 2), removed: patrols[2], mark };
}

/** One change, as the page, link or phone makes it. `W`: what the test file's own setup returns. */
export interface Writer<W extends World = World> {
	/**
	 * Makes the change, and answers what the page does. `beforeForm` must run once the request has been let in: give it to
	 * `pageEvent`. An action that reads no form, or a function, awaits it first.
	 */
	act: (w: W, beforeForm: () => Promise<void>) => Promise<unknown>;
	/** Whether the answer (or what was thrown) says that the change is refused. Default: 409 with `ARCHIVED`. */
	refused?: (answer: unknown) => boolean;
	/** What is left that isn't about a person, as `table.column`, such as the name of a patrol it created. */
	stays?: string[];
}

/** 409 with the reason, thrown or as a `fail`. */
export const saysArchived = (answer: unknown) => {
	const { status, body, data } = (answer ?? {}) as { status?: number; body?: unknown; data?: unknown };
	return status === 409 && JSON.stringify(body ?? data ?? '').includes(ARCHIVED);
};
/** Refused in any way: an error, or a `fail`. A redirect is how a page says that it went well. */
const failed = (answer: unknown) => answer instanceof Error || ((answer as { status?: number } | undefined)?.status ?? 0) >= 400;
const nothing = async () => {};
/** The answer, or what was thrown instead. */
const answerOf = (run: Promise<unknown>) => run.catch((e: unknown) => e);

/**
 * Tests each writer in three orders. (1) It is saved before the personal-data removal, and then removed with the rest.
 * (2) It is saved after the removal: refused. (3) Both at once, whichever comes first: neither fails.
 * Every time nothing about a person is left, and the results don't change after the removal.
 * `setup` adds what the rows need to a new world; each case gets its own.
 */
export function testWriters<W extends World>(writers: Record<string, Writer<W>>, setup: (w: World) => Promise<W>) {
	afterAll(async () => {
		if (made.comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, made.comps));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
		made.comps = [];
		made.users = [];
	});

	const compOf = async (w: W) => (await db.select().from(schema.competition).where(eq(schema.competition.id, w.comp.id)))[0];
	const results = async (w: W) => computeResults(await loadResultsInput(await compOf(w)));
	const close = (w: W) => db.update(schema.competition).set({ status: 'closed' }).where(eq(schema.competition.id, w.comp.id));
	const remove = (w: W) => anonymiseCompetition(withoutAccount(w.comp.id), { kind: 'user', userId: w.owner });
	async function nothingLeft(w: W, stays: string[] = []) {
		const c = await compOf(w);
		expect([!!c.anonymisedAt, c.status]).toEqual([true, 'closed']);
		expect((await whereStored(db, w.mark)).filter((place) => !stays.includes(place))).toEqual([]);
		expect(await personalDataLeft(w.comp.id)).toEqual({ patrols: 0, other: false });
	}

	// Each case makes a world of its own, which takes its time on a busy machine.
	describe.each(Object.keys(writers))('%s', { timeout: 30_000 }, (name) => {
		const { act, refused = saysArchived, stays } = writers[name];

		it('before the removal is saved, and what is personal is then removed', async () => {
			const w = await setup(await newWorld());
			expect(await answerOf(act(w, nothing))).not.toSatisfy(failed);
			await close(w);
			const before = await results(w);
			await remove(w);
			await nothingLeft(w, stays);
			expect(await results(w)).toEqual(before);
		});

		it('after the removal is refused', async () => {
			const w = await setup(await newWorld());
			let before: unknown;
			let ran = false;
			const answer = await answerOf(
				act(w, async () => {
					await close(w);
					before = await results(w);
					await remove(w);
					ran = true;
				})
			);
			expect(ran, 'the writer must run beforeForm').toBe(true);
			expect(answer).toSatisfy(refused);
			await nothingLeft(w);
			expect(await results(w)).toEqual(before);
		});

		it.each(['the removal', 'the change'])('at the same time as the removal, with %s first', async (first) => {
			const w = await setup(await newWorld());
			await close(w);
			let answer: unknown;
			const runs = [() => remove(w), async () => void (answer = await answerOf(act(w, nothing)))];
			const [removal] = await inTurn(holding(w.comp.id), ...(first === 'the removal' ? runs : runs.toReversed())).then((r) =>
				first === 'the removal' ? r : r.toReversed()
			);
			expect(removal).toMatchObject({ status: 'fulfilled', value: { changed: true } });
			// The competition is closed, which some changes are refused for. Nothing may fail for any other reason.
			if (failed(answer) && !refused(answer)) expect((answer as { status?: number }).status, String(answer)).toBeOneOf([400, 403, 404, 409]);
			await nothingLeft(w, stays);
		});
	});
}
