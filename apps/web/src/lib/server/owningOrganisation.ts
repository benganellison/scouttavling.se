/**
 * Owning organisations (GLOSSARY.md): the one place that knows what a person can choose, whether a choice is allowed,
 * and how it is stored. Pages show `ownerChoices`, and the form sends back a choice's `key`. What is saved comes from
 * `chooseOwner`, inside the transaction that saves it, or from `inheritedOwner` when it is copied.
 *
 * Kit-free like competitions.ts (db/index.ts only for types), since the gokapp import uses it.
 */
import { eq } from 'drizzle-orm';
import * as schema from './db/schema.ts';
import type { CompRow, Queryable, Tx } from './db/index.ts';

/** How a competition and a series store their owning organisation. */
export type OwnerColumns = Pick<CompRow, 'ownerGroupKind' | 'ownerGroupNo' | 'ownerGroupName'>;

export interface OwnerChoice {
	/** Kind and number together: what a form sends. */
	key: string;
	name: string;
}

/** An organisation that there is: it has a kind and a number. */
interface Organisation {
	kind: NonNullable<OwnerColumns['ownerGroupKind']>;
	no: string;
	name: string | null;
}

const keyOf = (o: Organisation) => `${o.kind}:${o.no}`;
const toColumns = (o: Organisation): OwnerColumns => ({ ownerGroupKind: o.kind, ownerGroupNo: o.no, ownerGroupName: o.name });
/** An older version writes no kind: what has a number is then a kår. */
const fromColumns = (c: OwnerColumns): Organisation | null =>
	c.ownerGroupNo ? { kind: c.ownerGroupKind ?? 'kar', no: c.ownerGroupNo, name: c.ownerGroupName } : null;

/** What the person can choose now: their kårer, from the latest login. */
async function ownOrganisations(q: Queryable, userId: string): Promise<Organisation[]> {
	const [u] = await q.select({ groups: schema.appUser.groups }).from(schema.appUser).where(eq(schema.appUser.id, userId)).limit(1);
	return (u?.groups ?? []).map((g) => ({ kind: 'kar', no: g.groupNo, name: g.name }));
}

/** The person's own, and before them the present one when it isn't among them: it can always be kept. */
async function available(q: Queryable, userId: string, present?: OwnerColumns): Promise<Organisation[]> {
	const own = await ownOrganisations(q, userId);
	const kept = present && fromColumns(present);
	return kept && !own.some((o) => keyOf(o) === keyOf(kept)) ? [kept, ...own] : own;
}

/** The choices for a form. `present`: the competition whose owning organisation is being changed. */
export async function ownerChoices(q: Queryable, userId: string, present?: OwnerColumns): Promise<OwnerChoice[]> {
	return (await available(q, userId, present)).map((o) => ({ key: keyOf(o), name: o.name ?? o.no }));
}

/** The key of the present owning organisation, or '' when there is none. */
export function ownerKey(present: OwnerColumns): string {
	const o = fromColumns(present);
	return o ? keyOf(o) : '';
}

/** Whether `chooseOwner` would accept what a form sent, for a form that shows all its errors before anything is saved. */
export async function mayChooseOwner(q: Queryable, userId: string, sent: string): Promise<boolean> {
	return (await available(q, userId)).some((o) => keyOf(o) === sent);
}

/**
 * What to save for the choice that a form sent, or null when the person can't make it. Takes the transaction that
 * saves it, so that what was taken from the person a moment ago counts.
 */
export async function chooseOwner(tx: Tx, userId: string, sent: string, present?: OwnerColumns): Promise<OwnerColumns | null> {
	const chosen = (await available(tx, userId, present)).find((o) => keyOf(o) === sent);
	return chosen ? toColumns(chosen) : null;
}

/** What a copy gets: next year's competition, a series made from a competition, and an imported year in a series. */
export function inheritedOwner(from: OwnerColumns): OwnerColumns {
	const o = fromColumns(from);
	return o ? toColumns(o) : { ownerGroupKind: null, ownerGroupNo: null, ownerGroupName: from.ownerGroupName };
}
