/**
 * The one way to change something in a competition. `inCompetition` opens the transaction, locks the
 * competition, checks that its personal data has not been removed and that the person still may do it (right.ts), and
 * gives a handle (`HeldCompetition`). Whatever writes takes the handle instead of a transaction, so it can't be called
 * without the lock.
 *
 *     const { right } = await requireCompetition(event, event.params.slug);
 *     await inCompetition(right, async (c) => {
 *         await c.tx.update(…);
 *         recordChange(c, 'station', id);
 *     }, { lock: 'edit' });
 *
 * Lock order: the competition, the account of whoever asks (its turn, not its row), and for a site admin their role
 * and temporary access (right.ts), the organisation that is chosen as its owner and then the accounts of those who choose
 * (owningOrganisation.ts), its patrols in id order (`lockPatrols`), their members and other rows, and last the change
 * counter, which the entry takes itself when it writes what `recordChange` noted. For what a series' editions share:
 * the editions in id order, the series, and then the account. For an organisation with what it owns: its competitions in id
 * order, its series in id order, the account, and then the organisation (`inOwnedByOrganisation`).
 *
 * Nobody waits for their turn with an account after taking anything that is further on in this order. A suspension
 * (`setUserSuspended`) waits for two turns, in id order, before it takes a row, and nothing else holds an account's row
 * `for update`. A function that is called with a handle passes it on, and never opens a second entry: that would wait
 * for the first one.
 */
import { error, isHttpError } from '@sveltejs/kit';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Change, ChangeKind } from './changes.ts';
import { db, schema, type CompRow, type Tx } from './db/index.ts';
import { GAVE_UP_WAITING } from './locks.ts';
import { isOwnedBy } from './owningOrganisation.ts';
import {
	ACCOUNT_SUSPENDED,
	checkEdition,
	checkOrganisationRight,
	checkRight,
	checkSeriesRight,
	holdAccount,
	type OrganisationRight,
	type Right,
	type SeriesRight
} from './right.ts';

/** Why nothing can be changed after "Ta bort personuppgifter". */
export const ARCHIVED = 'Tävlingen är arkiverad och kan inte ändras. Personuppgifterna är borttagna, så inget sparades.';
/** When the competition can't be had within the database's time limits (db/index.ts). */
export const BUSY = 'Många sparar just nu, så ändringen sparades inte. Försök igen om en stund.';

/**
 * How the competition is held until the transaction ends. Ask for what is needed at once: it is never raised later.
 * This is the list of what takes which; why is at the writer, where it isn't plain.
 * - `share`: most changes, such as scores, a patrol's status or payment, removing a patrol, and messages. They don't
 *   wait for each other, only for `alone`.
 * - `edit`: changes the competition's own row, creates, restores or permanently deletes patrols, saves the organisers'
 *   patrol form, or edits the setup (stations, classes, days, codes, distribution). One at a time; phones and other
 *   `share` don't wait.
 * - `alone`: the only one that changes anything, phones included: personal-data removal, ownership, suspension, and what
 *   depends on there being no scores or patrols (deleting a station or a class, and saving a station where an item goes
 *   or counts in another way). Also the personal-data export, which reads everything as it is at one moment.
 */
export type Lock = 'share' | 'edit' | 'alone';
const STRENGTH = { share: 'key share', edit: 'no key update', alone: 'update' } as const;
/** The locks that will do where `L` is needed. */
type AtLeast<L extends Lock> = { share: Lock; edit: 'edit' | 'alone'; alone: 'alone' }[L];

class Held<L extends Lock> {
	#tx: Tx;
	#changes = new Map<string, Change>();
	#usable = true;
	#checkMayChange: () => void;
	constructor(
		tx: Tx,
		/** The competition as it was when it was locked. */
		readonly comp: CompRow,
		readonly lock: L,
		checkMayChange: () => void = () => {}
	) {
		this.#checkMayChange = checkMayChange;
		this.#tx = tx;
	}

	get id(): string {
		return this.comp.id;
	}
	/** The transaction. Not to be kept: it ends with the function that got the handle. Throws 423 for a suspended edition (`inEditions`). */
	get tx(): Tx {
		this.#check();
		this.#checkMayChange();
		return this.#tx;
	}

	static note(c: Held<Lock>, kind: ChangeKind, entityId: string | null) {
		c.#check();
		c.#changes.set(`${kind} ${entityId}`, { kind, entityId });
	}
	/** Ends the use of the handle, and returns what was noted. */
	static close(c: Held<Lock>): Change[] {
		c.#usable = false;
		return [...c.#changes.values()];
	}
	#check() {
		if (!this.#usable) throw new Error('This handle can’t be used any more: its transaction has ended');
	}
}

/**
 * A competition that is locked, by one of the functions below and nothing else. As a parameter it says which lock is
 * needed: any for `HeldCompetition`, and `edit` or stronger for `HeldCompetition<'edit'>`.
 */
export type HeldCompetition<L extends Lock = 'share'> = Held<AtLeast<L>>;

/**
 * Notes that something changed, for live screens and phones: call it for every write they should see. The entry
 * saves what was noted last in the transaction, each change once, however often and early it was noted.
 */
export function recordChange(c: HeldCompetition, kind: ChangeKind, entityId: string | null = null): void {
	Held.note(c, kind, entityId);
}

/**
 * Appends to the competition's change feed and wakes SSE listeners on every instance (pg_notify is only a hint;
 * consumers resume from change_log.seq).
 */
async function appendChanges(tx: Tx, competitionId: string, changes: readonly Change[]): Promise<void> {
	if (!changes.length) return;
	const rows = await tx
		.insert(schema.changeLog)
		.values(changes.map((c) => ({ competitionId, ...c })))
		.returning({ seq: schema.changeLog.seq, kind: schema.changeLog.kind });
	const hints = rows.map((r) => ({ c: competitionId, k: r.kind, s: r.seq }));
	await tx.execute(sql`select pg_notify('changes', hint::text) from json_array_elements(${JSON.stringify(hints)}::json) hint`);
}

/** Runs `fn`, and then saves what it noted in `held`: one competition at a time, always in the same order. */
async function transaction<T>(fn: (tx: Tx, held: Held<Lock>[]) => Promise<T>): Promise<T> {
	return db.transaction(async (tx) => {
		const held: Held<Lock>[] = [];
		opened.set(tx, held);
		const close = () => held.map((c) => ({ id: c.id, noted: Held.close(c) })).sort((a, b) => (a.id < b.id ? -1 : 1));
		try {
			const result = await fn(tx, held);
			for (const { id, noted } of close()) await appendChanges(tx, id, noted);
			return result;
		} finally {
			close();
		}
	});
}
/** The competitions of each transaction that is running. */
const opened = new WeakMap<Tx, Held<Lock>[]>();

/**
 * Runs something that waits for a lock, here or in a writer. Answers 503 (`BUSY`), with PostgreSQL's error as its `cause`,
 * when PostgreSQL gives up waiting for it.
 */
export async function inTime<T>(locking: PromiseLike<T>): Promise<T> {
	try {
		return await locking;
	} catch (e) {
		const cause = (e as Error).cause as { code?: string } | undefined;
		if (!cause?.code || !GAVE_UP_WAITING.includes(cause.code)) throw e;
		throw busy(cause);
	}
}
function busy(cause: unknown): unknown {
	try {
		error(503, BUSY);
	} catch (answer) {
		return Object.assign(answer as object, { cause });
	}
}

/**
 * Changes something in the competition: see the top of this file. Answers 409 (`ARCHIVED`) when its personal data has
 * been removed, unless `archived` is 'allow', which is for the few changes that are meant for an archived competition.
 * `suspended: 'allow'` is for what its owners may still do in a suspended one.
 * Then answers what `checkRight` does, and 503 (`BUSY`) when others hold the competition or the account for too long.
 */
export async function inCompetition<T, L extends Lock = 'share'>(
	right: Right,
	fn: (c: HeldCompetition<NoInfer<L>>) => Promise<T>,
	{ lock, archived = 'refuse', suspended = 'refuse' }: { lock?: L; archived?: 'refuse' | 'allow'; suspended?: 'refuse' | 'allow' } = {}
): Promise<T> {
	return transaction(async (tx, held) => {
		const as: Lock = lock ?? 'share';
		const [comp] = await inTime(tx.select().from(schema.competition).where(eq(schema.competition.id, right.competitionId)).for(STRENGTH[as]));
		if (!comp) error(404, 'Tävlingen finns inte');
		if (comp.anonymisedAt && archived === 'refuse') error(409, ARCHIVED);
		await inTime(checkRight(tx, right, comp, suspended));
		const c = new Held(tx, comp, as as AtLeast<L>);
		held.push(c);
		return fn(c);
	});
}

/**
 * Changes something that all editions of a series share, such as its look, one at a time for the series. Archived
 * editions are included. Two at once don't deadlock: `editions` are locked in id order, and their changes are saved in
 * that order. Answers what `checkSeriesRight` does, and 503 (`BUSY`). Write to the series with `tx`, and to an edition with
 * its own: that answers 423 when the edition is suspended, and the others can still be changed.
 */
export async function inEditions<T, L extends Exclude<Lock, 'alone'> = 'share'>(
	right: SeriesRight,
	fn: (tx: Tx, editions: HeldCompetition<NoInfer<L>>[]) => Promise<T>,
	{ lock }: { lock?: L } = {}
): Promise<T> {
	return transaction(async (tx, held) => {
		const as: Lock = lock ?? 'share';
		const { competition: c, series: s } = schema;
		const rows = await inTime(tx.select().from(c).where(eq(c.seriesId, right.seriesId)).orderBy(asc(c.id)).for(STRENGTH[as]));
		await inTime(tx.select({ id: s.id }).from(s).where(eq(s.id, right.seriesId)).for('no key update'));
		await inTime(checkSeriesRight(tx, right));
		const editions = rows.map((comp) => new Held(tx, comp, as as AtLeast<L>, () => checkEdition(right, comp)));
		held.push(...editions);
		return fn(tx, editions);
	});
}

/** An organisation outside Scoutnet with everything it owns, locked. Archived and suspended competitions are included. */
export interface OrganisationAndOwned {
	tx: Tx;
	organisation: typeof schema.organisation.$inferSelect;
	competitions: HeldCompetition<'edit'>[];
	series: (typeof schema.series.$inferSelect)[];
}

class OwnsMoreNow extends Error {}
const TRIES = 5;

/**
 * Changes an organisation outside Scoutnet together with everything it owns, also what it got while this waited. Locks the
 * competitions in id order, the series in id order, the site admin's account and the organisation. Nothing can become its
 * own while that is held (owningOrganisation.ts). What did just before can't be locked in the right order any more, so it
 * then starts again, and `fn` runs only when everything is held. Returns null when there is no such organisation. Answers
 * 404 to anybody but a site admin, and 503 (`BUSY`).
 */
export async function inOwnedByOrganisation<T>(right: OrganisationRight, fn: (held: OrganisationAndOwned) => Promise<T>): Promise<T | null> {
	for (let n = 0; n < TRIES; n++) {
		try {
			return await tryInOwnedByOrganisation(right, fn);
		} catch (e) {
			if (!(e instanceof OwnsMoreNow)) throw e;
		}
	}
	error(503, BUSY);
}

async function tryInOwnedByOrganisation<T>(right: OrganisationRight, fn: (held: OrganisationAndOwned) => Promise<T>): Promise<T | null> {
	return transaction(async (tx, held) => {
		const { competition: c, series: s, organisation: o } = schema;
		const comps = await inTime(tx.select().from(c).where(isOwnedBy(c, right.organisationId)).orderBy(asc(c.id)).for(STRENGTH.edit));
		const series = await inTime(tx.select().from(s).where(isOwnedBy(s, right.organisationId)).orderBy(asc(s.id)).for('no key update'));
		await inTime(checkOrganisationRight(tx, right));
		const [organisation] = await inTime(tx.select().from(o).where(eq(o.id, right.organisationId)).for('update'));
		if (!organisation) return null;
		const locked = new Set([...comps, ...series].map((x) => x.id));
		const ownedNow = [
			...(await tx.select({ id: c.id }).from(c).where(isOwnedBy(c, organisation.id))),
			...(await tx.select({ id: s.id }).from(s).where(isOwnedBy(s, organisation.id)))
		];
		if (ownedNow.some((x) => !locked.has(x.id))) throw new OwnsMoreNow();
		const competitions = comps.map((comp) => new Held(tx, comp, 'edit' as const));
		held.push(...competitions);
		return fn({ tx, organisation, competitions, series });
	});
}

/**
 * Creates a competition for the person with `create`, which returns its id, and gives `fn` the handle for the rest of
 * its setup. Answers 403 when their account is suspended, and 503 (`BUSY`).
 */
export async function inNewCompetition<T>(userId: string, create: (tx: Tx) => Promise<string>, fn: (c: HeldCompetition<'alone'>) => Promise<T>): Promise<T> {
	return transaction(async (tx, held) => {
		if (!(await inTime(holdAccount(tx, userId)))) error(403, ACCOUNT_SUSPENDED);
		return fn(await made(tx, held, await create(tx)));
	});
}

/** The handle for a competition that was created with `c.tx`, such as the next edition of `c`. */
export async function newCompetition(c: HeldCompetition, id: string): Promise<HeldCompetition<'alone'>> {
	return made(c.tx, opened.get(c.tx)!, id);
}

/** Nobody else sees the competition yet, so it needs no lock: this makes sure of that. */
async function made(tx: Tx, held: Held<Lock>[], id: string): Promise<Held<'alone'>> {
	const c = schema.competition;
	const [comp] = await tx
		.select()
		.from(c)
		.where(and(eq(c.id, id), sql`${c}.xmin = pg_current_xact_id()::xid`));
	if (!comp || held.some((h) => h.id === id)) throw new Error('The competition was not created in this transaction');
	const handle = new Held(tx, comp, 'alone' as const);
	held.push(handle);
	return handle;
}

/** Locks patrols, removed ones too, in id order, and reads them: those of `ids` that the competition has, or all of them. Answers 503 (`BUSY`). */
export async function lockPatrols(c: HeldCompetition, ids?: readonly string[]): Promise<(typeof schema.patrolWithRemoved.$inferSelect)[]> {
	if (ids && !ids.length) return [];
	const p = schema.patrolWithRemoved;
	return inTime(
		c.tx
			.select()
			.from(p)
			.where(and(eq(p.competitionId, c.id), ids && inArray(p.id, [...ids])))
			.orderBy(asc(p.id))
			.for('update')
	);
}

/**
 * For an action whose page keeps what was typed when it gets a `fail`: runs `change`, and when the competition is
 * archived answers `refused(ARCHIVED)`, for example `(text) => fail(409, { values, errors: { form: text } })`.
 * Everything else that `change` throws goes on.
 */
export async function unlessArchived<T, R>(change: () => Promise<T>, refused: (text: string) => R): Promise<T | R> {
	try {
		return await change();
	} catch (e) {
		if (isHttpError(e, 409) && e.body.message === ARCHIVED) return refused(ARCHIVED);
		throw e;
	}
}

/** The same for the pages that change a competition `byLink` (right.ts), which are also refused when it is suspended. */
export async function unlessClosedToLinks<T, R>(change: () => Promise<T>, refused: (status: 409 | 423, text: string) => R): Promise<T | R> {
	try {
		return await unlessArchived(change, (text) => refused(409, text));
	} catch (e) {
		if (isHttpError(e, 423)) return refused(423, e.body.message);
		throw e;
	}
}
