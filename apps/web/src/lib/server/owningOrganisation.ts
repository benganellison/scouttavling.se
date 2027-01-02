/**
 * Owning organisations (GLOSSARY.md): the one place that knows what a person can choose, whether a choice is allowed,
 * and how it is stored. Pages show `ownerChoices`, and the form sends back a choice's `key`. What is saved comes from
 * `chooseOwner`, inside the transaction that saves it, or when it is copied from `ownerForNextYear` or `inheritedOwner`.
 *
 * A kår is the person's from the latest login. An organisation outside Scoutnet is theirs as long as they represent it
 * and it isn't stopped (organisations.ts), which is read each time.
 *
 * Lock order: the competition and the account of whoever asks (inCompetition.ts), the organisation, and then other
 * people's accounts, in id order and by their rows only. `chooseOwner`, `ownerForNextYear` and `inheritedOwner` hold the
 * organisation's row `for share` until the choice or the copy is saved. Whatever stops or renames an organisation, or
 * removes somebody who represents it (organisations.ts), must hold that row with an ordinary update or `for update`: then
 * it is either seen by them or waits for them. One that also changes what the organisation owns goes through
 * `inOwnedByOrganisation` (inCompetition.ts). Call the three through `inTime` (inCompetition.ts), which answers when the
 * row can't be had in time.
 *
 * Kit-free like competitions.ts (db/index.ts only for types), since the gokapp import uses it.
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, sql } from 'drizzle-orm';
import * as schema from './db/schema.ts';
import type { CompRow, Queryable, Tx } from './db/index.ts';
import { UUID } from '#lib/uuid.ts';

/** What to say when a choice is missing or refused. The same for an organisation that doesn't exist. */
export const CHOOSE_OWNER = 'Välj en arrangerande organisation i listan.';

/** How a competition and a series store their owning organisation. */
export type OwnerColumns = Pick<CompRow, 'ownerGroupKind' | 'ownerGroupNo' | 'ownerGroupName'>;

export interface OwnerChoice {
	/** Kind and number together: what a form sends. */
	key: string;
	/** As the list shows it. */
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

/** The number of an organisation outside Scoutnet is its `organisation.id`. A kår's, from Scoutnet, never looks like one. */
const isId = (no: string) => UUID.test(no);

/**
 * A version before migration 0007 writes the number and the name, and leaves the kind as it was (docs/dev/MIGRATIONS.md
 * §11). So the number decides when there is no kind, or when the kind says organisation and the number can't be one's.
 */
function kindOf(kind: OwnerColumns['ownerGroupKind'], no: string): Organisation['kind'] {
	if (kind === null) return isId(no) ? 'organisation' : 'kar';
	return kind === 'organisation' && !isId(no) ? 'kar' : kind;
}
const fromColumns = (c: OwnerColumns): Organisation | null =>
	c.ownerGroupNo ? { kind: kindOf(c.ownerGroupKind, c.ownerGroupNo), no: c.ownerGroupNo, name: c.ownerGroupName } : null;

type OneOrMoreUsers = string | readonly string[];

function accountsOf(q: Queryable, who: OneOrMoreUsers) {
	const u = schema.appUser;
	return q
		.select({ groups: u.groups, memberNo: u.memberNo })
		.from(u)
		.where(inArray(u.id, [who].flat()))
		.orderBy(sql`${desc(u.lastLoginAt)} nulls last`, asc(u.id));
}

function representedOrganisations(q: Queryable, accounts: { memberNo: string }[], state: 'open' | 'stopped') {
	const memberNos = accounts.map((x) => x.memberNo);
	const { organisation: o, organisationRepresentative: r } = schema;
	return q
		.selectDistinct({ no: o.id, name: o.name })
		.from(r)
		.innerJoin(o, eq(o.id, r.organisationId))
		.where(and(inArray(r.memberNo, memberNos), state === 'open' ? isNull(o.stoppedAt) : isNotNull(o.stoppedAt)))
		.orderBy(asc(o.name), asc(o.id));
}

async function ownOrganisations(q: Queryable, who: OneOrMoreUsers): Promise<Organisation[]> {
	const users = await accountsOf(q, who);
	if (!users.length) return [];
	const represented = await representedOrganisations(q, users, 'open');
	const all = [
		...users.flatMap((x) => x.groups.map((g) => ({ kind: 'kar' as const, no: g.groupNo, name: g.name }))),
		...represented.map((g) => ({ kind: 'organisation' as const, ...g }))
	];
	const keys = all.map(keyOf);
	return all.filter((o, i) => keys.indexOf(keyOf(o)) === i);
}

async function available(q: Queryable, who: OneOrMoreUsers, present?: OwnerColumns): Promise<Organisation[]> {
	const own = await ownOrganisations(q, who);
	const kept = present && fromColumns(present);
	if (!kept) return own;
	const i = own.findIndex((o) => keyOf(o) === keyOf(kept));
	if (i < 0) return [kept, ...own];
	return kept.kind === 'organisation' ? own.with(i, kept) : own;
}

/** Holds the organisation that is being chosen, unless it is a kår or the present one. See the lock order above. */
export async function holdChosen(tx: Tx, sent: string, present?: OwnerColumns): Promise<{ orgNo: string } | null> {
	const id = sent.startsWith('organisation:') ? sent.slice('organisation:'.length) : '';
	if (!isId(id) || (present && ownerKey(present) === sent)) return null;
	const o = schema.organisation;
	const [held] = await tx.select({ orgNo: o.orgNo }).from(o).where(eq(o.id, id)).for('share');
	return held ?? null;
}

/** The choices for a form, for several people what any of them can choose. `present`: the competition whose owning organisation is being changed. */
export async function ownerChoices(q: Queryable, who: OneOrMoreUsers, present?: OwnerColumns): Promise<OwnerChoice[]> {
	return (await available(q, who, present)).map((o) => ({ key: keyOf(o), name: shownName(o.kind, o.name ?? o.no) }));
}

export const shownName = (kind: Organisation['kind'], name: string) => (kind === 'organisation' ? `${name} (utanför Scoutnet)` : name);

export function ownerName(present: OwnerColumns): string | null {
	const o = fromColumns(present);
	return o ? shownName(o.kind, o.name ?? o.no) : present.ownerGroupName;
}

export type LoggedOwner = { kind: 'organisation'; no: string } | { kind: 'kar'; no: string; name: string | null };

export function loggedOwner(c: OwnerColumns): LoggedOwner | null {
	const o = fromColumns(c);
	if (!o) return null;
	return o.kind === 'organisation' ? { kind: o.kind, no: o.no } : { kind: o.kind, no: o.no, name: o.name };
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

/** What to say when `chooseOwner` gave null. It tells that the organisation is stopped only when one of `who` represents it. */
export async function whyRefused(q: Queryable, who: OneOrMoreUsers, sent: string): Promise<string> {
	const stopped = await representedOrganisations(q, await accountsOf(q, who), 'stopped');
	const refused = stopped.find((o) => keyOf({ kind: 'organisation', ...o }) === sent);
	return refused ? `Organisationen ${refused.name} är stoppad och kan inte väljas. Välj en annan arrangerande organisation.` : CHOOSE_OWNER;
}

/** Nothing is saved, since the choice can't be made. The message is for the person. */
export class OwnerRefused extends Error {}

/**
 * What to save for the choice that a form sent, or null when none of `who` can make it. The present one can always be
 * kept. Takes the transaction that saves it, so that what was taken from them a moment ago counts. When `who` depends on
 * what may change meanwhile, call `holdChosen` before finding out. Locks: see the top of this file.
 */
export async function chooseOwner(tx: Tx, who: OneOrMoreUsers, sent: string, present?: OwnerColumns): Promise<OwnerColumns | null> {
	// Before reading: whatever it had to wait for is then seen.
	await holdChosen(tx, sent, present);
	const chosen = (await available(tx, who, present)).find((o) => keyOf(o) === sent);
	return chosen ? toColumns(chosen) : null;
}

async function heldForCopy(tx: Tx, from: OwnerColumns): Promise<{ owner: OwnerColumns; stopped: boolean }> {
	const present = fromColumns(from);
	if (!present) return { owner: { ownerGroupKind: null, ownerGroupNo: null, ownerGroupName: from.ownerGroupName }, stopped: false };
	if (present.kind === 'kar') return { owner: toColumns(present), stopped: false };
	const o = schema.organisation;
	const [held] = await tx.select({ name: o.name, stoppedAt: o.stoppedAt }).from(o).where(eq(o.id, present.no)).for('share');
	return { owner: toColumns({ ...present, name: held?.name ?? present.name }), stopped: !!held?.stoppedAt };
}

/**
 * What an imported year in a series gets, also when the organisation is stopped. One outside Scoutnet has its present
 * name there. Takes the transaction that saves the copy, and holds the organisation as `chooseOwner` does.
 */
export async function inheritedOwner(tx: Tx, from: OwnerColumns): Promise<OwnerColumns> {
	return (await heldForCopy(tx, from)).owner;
}

/** What the form for next year's competition must ask for, with the name of the one that is stopped. null: nothing. */
export async function askForNextYear(q: Queryable, userId: string, from: OwnerColumns): Promise<{ stopped: string; choices: OwnerChoice[] } | null> {
	const present = fromColumns(from);
	if (present?.kind !== 'organisation') return null;
	const o = schema.organisation;
	const [stopped] = await q
		.select({ name: o.name })
		.from(o)
		.where(and(eq(o.id, present.no), isNotNull(o.stoppedAt)));
	return stopped ? { stopped: stopped.name, choices: await ownerChoices(q, userId) } : null;
}

/** What to say when next year's competition needs a choice and `sent` isn't one that the person can make, or null. */
export async function refusedForNextYear(q: Queryable, userId: string, from: OwnerColumns, sent: string): Promise<string | null> {
	const ask = await askForNextYear(q, userId, from);
	if (!ask || ask.choices.some((c) => c.key === sent)) return null;
	return ask.choices.length
		? whyRefused(q, userId, sent)
		: `Organisationen ${ask.stopped} är stoppad, och du har ingen annan organisation att välja. Tävlingen kan inte skapas.`;
}

const openAgain = (name: string | null) => `Organisationen ${name} är öppen igen, och blir arrangerande organisation om du skapar tävlingen nu.`;

/**
 * What to say beside the other errors when the form for next year's competition asked, and doesn't when it comes back: the
 * choice is then gone. null when the organisation isn't one outside Scoutnet that is open. Never a reason to refuse by itself.
 */
export async function openAgainForNextYear(q: Queryable, from: OwnerColumns): Promise<string | null> {
	const present = fromColumns(from);
	if (present?.kind !== 'organisation') return null;
	const o = schema.organisation;
	const [open] = await q
		.select({ name: o.name })
		.from(o)
		.where(and(eq(o.id, present.no), isNull(o.stoppedAt)));
	return open ? openAgain(open.name) : null;
}

/** What the form for next year's competition sent. */
export interface NextYearChoice {
	/** The key of the chosen organisation, or ''. */
	sent: string;
	/** Whether the form asked, since the organisation was stopped when it was loaded. */
	asked: boolean;
}

/**
 * What next year's competition, and a series that is made with it, gets: what the year it is made from has, with its
 * present name. The choice counts instead only when that is an organisation outside Scoutnet that is stopped, or was when
 * the form asked. Throws `OwnerRefused` when a choice counts and the person can't make it, or is needed and missing. Holds
 * both organisations, first the one it is made from.
 */
export async function ownerForNextYear(tx: Tx, userId: string, from: OwnerColumns, { sent, asked }: NextYearChoice): Promise<OwnerColumns> {
	const { owner, stopped } = await heldForCopy(tx, from);
	const openedSinceAsked = asked && !!sent && owner.ownerGroupKind === 'organisation';
	if (!stopped && !openedSinceAsked) return owner;
	const chosen = sent && (await chooseOwner(tx, userId, sent));
	if (chosen) return chosen;
	throw new OwnerRefused((await refusedForNextYear(tx, userId, from, sent)) ?? `Organisationen du valde kan inte användas. ${openAgain(owner.ownerGroupName)}`);
}

/** What an organisation outside Scoutnet owns, and never what a kår with the same number does. */
export const isOwnedBy = (table: typeof schema.competition | typeof schema.series, organisationId: string) =>
	and(eq(table.ownerGroupNo, organisationId), sql`${table.ownerGroupKind} is distinct from 'kar'`);

export async function ownedByOrganisation(q: Queryable, organisationId: string) {
	const [c, s] = [schema.competition, schema.series];
	const [competitions, series] = await Promise.all([
		q
			.select({ slug: c.slug, name: c.name, status: c.status, startDate: c.startDate, endDate: c.endDate })
			.from(c)
			.where(isOwnedBy(c, organisationId))
			.orderBy(desc(c.startDate), asc(c.name)),
		q.select({ slug: s.slug, name: s.name }).from(s).where(isOwnedBy(s, organisationId)).orderBy(asc(s.name))
	]);
	return { competitions, series };
}
