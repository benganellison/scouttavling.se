/**
 * Who asks for a change, and by what right. Whoever lets a request in makes a `Right`, and the entry
 * (inCompetition.ts) checks it when it holds what is changed, so that it still holds when the change is saved.
 *
 * inCompetition.ts, auth.ts and siteAdmin.ts import this module, so it can't import them, except for types.
 */
import { error } from '@sveltejs/kit';
import { and, eq, inArray, isNull, sql } from 'drizzle-orm';
import { accountLockKey } from './locks.ts';
import type { CompetitionRole, SessionUser } from './auth.ts';
import { schema, type CompRow, type Tx } from './db/index.ts';
import { refuseIfSuspended } from './suspended.ts';

export const NOT_YOUR_COMPETITION = 'Du har inte behörighet till den här tävlingen';
export const NOT_YOUR_SERIES = 'Du har inte behörighet till den här serien';
export const COMPETITION_SUSPENDED = 'Tävlingen är tillfälligt avstängd av plattformsadministratören och kan inte ändras.';
export const ACCOUNT_SUSPENDED = 'Ditt konto är tillfälligt avstängt. Kontakta den som arrangerar tävlingen eller info@scouttavling.se.';

/** What everybody but site admins gets. */
export function notFound(): never {
	error(404, 'Sidan finns inte');
}

interface RoleHolder {
	userId: string;
	roles: readonly CompetitionRole[];
	temporaryAccess: boolean;
}
type Account = ({ as: 'role holder' } & RoleHolder) | { as: 'site admin'; userId: string };
type Who = Account | { as: 'link' } | { as: 'no account' };

class CompetitionRight {
	#who: Who;
	constructor(
		readonly competitionId: string,
		who: Who
	) {
		this.#who = who;
	}
	static who(right: CompetitionRight): Who {
		return right.#who;
	}
}
class WholeSeriesRight {
	#who: Account;
	constructor(
		readonly seriesId: string,
		who: Account
	) {
		this.#who = who;
	}
	static who(right: WholeSeriesRight): Account {
		return right.#who;
	}
}
class WholeOrganisationRight {
	#siteAdmin: string;
	constructor(
		readonly organisationId: string,
		siteAdmin: string
	) {
		this.#siteAdmin = siteAdmin;
	}
	static siteAdmin(right: WholeOrganisationRight): string {
		return right.#siteAdmin;
	}
}
/** The right to change a competition. Made by the functions below and nothing else. */
export type Right = CompetitionRight;
/** The right to change what a series' editions share, and who organises it. */
export type SeriesRight = WholeSeriesRight;
/** The right to change an organisation outside Scoutnet together with what it owns. Only site admins have it. */
export type OrganisationRight = WholeOrganisationRight;

export const ORGANISERS: readonly CompetitionRole[] = ['owner', 'organiser'];

/** For somebody with any of `roles`: their own or, with `temporaryAccess`, through any access a site admin has when it is checked. */
export const byRole = (competitionId: string, holder: RoleHolder): Right => new CompetitionRight(competitionId, { as: 'role holder', ...holder });

/** For what site admins do from /site-admin, also in a suspended competition. */
export const asSiteAdmin = (competitionId: string, { id: userId }: Pick<SessionUser, 'id'>): Right =>
	new CompetitionRight(competitionId, { as: 'site admin', userId });

/** For those who register a patrol, or have its manage link. The writer checks the rest, such as whether registration is open. */
export const byLink = (competitionId: string): Right => new CompetitionRight(competitionId, { as: 'link' });

/** For phones, which `authenticateDevice` checks (field/device.ts). */
export const withoutAccount = (competitionId: string): Right => new CompetitionRight(competitionId, { as: 'no account' });

export const asSeriesOrganiser = (seriesId: string, { id: userId }: Pick<SessionUser, 'id'>): SeriesRight =>
	new WholeSeriesRight(seriesId, { as: 'role holder', userId, roles: ORGANISERS, temporaryAccess: false });

export const asSeriesSiteAdmin = (seriesId: string, { id: userId }: Pick<SessionUser, 'id'>): SeriesRight =>
	new WholeSeriesRight(seriesId, { as: 'site admin', userId });

export const asOrganisationSiteAdmin = (organisationId: string, { id }: Pick<SessionUser, 'id'>): OrganisationRight =>
	new WholeOrganisationRight(organisationId, id);

/**
 * Waits for the account's turn and keeps it until the transaction ends: `share` for whoever saves something with it,
 * `alone` for what ends a right of the account. Whoever asked first comes first. What is read in the next statement is
 * then true until the end. Take it before the account's row, and several in id order (lock order: inCompetition.ts).
 */
export async function waitForAccount(tx: Tx, userId: string, as: 'share' | 'alone'): Promise<void> {
	const key = accountLockKey(userId);
	await tx.execute(as === 'alone' ? sql`select pg_advisory_xact_lock(${key}::bigint)` : sql`select pg_advisory_xact_lock_shared(${key}::bigint)`);
}

/**
 * Whether the account of whoever asks can be used. Has its turn, so that a suspension is either seen or waits, and leaves
 * the row free for a login. Call it after the competition or the series is locked, and before everything else (lock
 * order: inCompetition.ts).
 */
export async function holdAccount(tx: Tx, userId: string): Promise<boolean> {
	await waitForAccount(tx, userId, 'share');
	const u = schema.appUser;
	const rows = await tx
		.select({ id: u.id })
		.from(u)
		.where(and(eq(u.id, userId), isNull(u.suspendedAt)));
	return rows.length > 0;
}

/** Whether the person is a site admin and isn't suspended. Holds the account and then the role, so that both last until the change is saved. */
export async function isSiteAdmin(tx: Tx, userId: string): Promise<boolean> {
	if (!(await holdAccount(tx, userId))) return false;
	const a = schema.siteAdmin;
	const rows = await tx.select({ userId: a.userId }).from(a).where(eq(a.userId, userId)).for('share');
	return rows.length > 0;
}

async function hasRole(tx: Tx, competitionId: string, { userId, roles }: RoleHolder): Promise<boolean> {
	const m = schema.competitionMember;
	const rows = await tx
		.select({ role: m.role })
		.from(m)
		.where(and(eq(m.competitionId, competitionId), eq(m.userId, userId), inArray(m.role, [...roles])))
		.limit(1);
	return rows.length > 0;
}

async function hasAccess(tx: Tx, competitionId: string, { userId, roles }: RoleHolder): Promise<boolean> {
	if (!(await isSiteAdmin(tx, userId))) return false;
	const x = schema.siteAdminAccess;
	const held = () =>
		tx
			.select({ expiresAt: x.expiresAt })
			.from(x)
			.where(and(eq(x.userId, userId), eq(x.competitionId, competitionId), isNull(x.endedAt), inArray(x.role, [...roles])))
			.for('share');
	const waitForRenewal = held;
	await waitForRenewal();
	return (await held()).some((access) => access.expiresAt > new Date());
}

async function organisesSeriesOrEdition(tx: Tx, seriesId: string, userId: string): Promise<boolean> {
	const { seriesMember: s, competitionMember: m, competition: c } = schema;
	const inSeries = await tx
		.select({ role: s.role })
		.from(s)
		.where(and(eq(s.seriesId, seriesId), eq(s.userId, userId)))
		.limit(1);
	if (inSeries.length) return true;
	const inEdition = await tx
		.select({ role: m.role })
		.from(m)
		.innerJoin(c, eq(c.id, m.competitionId))
		.where(and(eq(c.seriesId, seriesId), eq(m.userId, userId), inArray(m.role, [...ORGANISERS])))
		.limit(1);
	return inEdition.length > 0;
}

/**
 * Throws what the person is answered at the door when the right is gone: 403, or 404 for a site admin, and 423 in a
 * suspended competition unless `suspended` is 'allow'. Call it with the competition locked, and `comp` as it then is.
 */
export async function checkRight(tx: Tx, right: Right, comp: CompRow, suspended: 'refuse' | 'allow'): Promise<void> {
	const who = CompetitionRight.who(right);
	if (who.as === 'no account') return;
	const closed = suspended === 'refuse' && !!comp.suspendedAt;
	if (who.as === 'link') {
		if (closed) refuseIfSuspended(comp);
		return;
	}
	if (who.as === 'site admin') {
		if (!(await isSiteAdmin(tx, who.userId))) notFound();
		return;
	}
	const may = who.temporaryAccess ? await hasAccess(tx, comp.id, who) : (await holdAccount(tx, who.userId)) && (await hasRole(tx, comp.id, who));
	if (!may) error(403, NOT_YOUR_COMPETITION);
	if (closed) error(423, COMPETITION_SUSPENDED);
}

/** Throws 403, or 404 for a site admin. Call it with the series locked, after its editions when they are needed too. */
export async function checkSeriesRight(tx: Tx, right: SeriesRight): Promise<void> {
	const who = WholeSeriesRight.who(right);
	if (who.as === 'site admin') {
		if (!(await isSiteAdmin(tx, who.userId))) notFound();
		return;
	}
	if (!(await holdAccount(tx, who.userId)) || !(await organisesSeriesOrEdition(tx, right.seriesId, who.userId))) error(403, NOT_YOUR_SERIES);
}

/** Throws 404. Call it with the competitions and the series that the organisation owns locked. */
export async function checkOrganisationRight(tx: Tx, right: OrganisationRight): Promise<void> {
	if (!(await isSiteAdmin(tx, WholeOrganisationRight.siteAdmin(right)))) notFound();
}

/** Throws 423 when an edition is suspended, except for a site admin. The rest of the series can still be changed. */
export function checkEdition(right: SeriesRight, edition: CompRow): void {
	if (edition.suspendedAt && WholeSeriesRight.who(right).as !== 'site admin') error(423, COMPETITION_SUSPENDED);
}
