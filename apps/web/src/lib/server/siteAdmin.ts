import type { RequestEvent } from '@sveltejs/kit';
import { and, desc, eq, gt, ilike, inArray, isNull, or, sql } from 'drizzle-orm';
import { db, schema, type Tx } from './db/index.ts';
import { inCompetition, inTime, recordChange, type HeldCompetition } from './inCompetition.ts';
import { asSiteAdmin, isSiteAdmin, notFound, waitForAccount } from './right.ts';
import { writeAudit, type SiteAdminActor } from './audit.ts';
import { keptReason, type KeptReason } from './keptReason.ts';
import { memberNosIn } from './ownership.ts';
import { anonymiseCompetition } from './anonymise.ts';
import { personalDataLeftSql } from './personalData.ts';
import type { SessionUser } from './auth.ts';

/**
 * Site admin (platform operator), docs/architecture/04-security-and-operations.md §10.
 * - Granted/revoked only from the command line (scripts/site-admin.ts); never from the web.
 * - /site-admin answers 404 to everyone else, so its existence is not revealed.
 * - A site admin does not see a competition's admin pages by default: they take a time-limited,
 *   logged "Tillfällig åtkomst" with a reason, which the owners are shown.
 * - Every action needs a reason (keptReason.ts) and writes an audit row.
 */

export const ACCESS_HOURS = [1, 2, 4, 8] as const;
export const DEFAULT_ACCESS_HOURS = 2;

/** 404 for anyone but a site admin (also when logged out). */
export function requireSiteAdmin(event: Pick<RequestEvent, 'locals'>): SessionUser {
	const user = event.locals.user;
	if (!user?.siteAdmin) notFound();
	return user;
}

export function adminActor(user: Pick<SessionUser, 'id'>, reason: KeptReason): SiteAdminActor {
	return { kind: 'site_admin', userId: user.id, reason };
}

export class SiteAdminError extends Error {}

/** Throws SiteAdminError with what to say when the reason is refused. */
export function needReason(...typedAndKnown: Parameters<typeof keptReason>): KeptReason {
	const r = keptReason(...typedAndKnown);
	if ('error' in r) throw new SiteAdminError(r.error);
	return r.reason;
}

const reasonAboutCompetition = async (competitionId: string, typed: unknown) =>
	needReason(typed, { memberNos: await memberNosIn(db, { kind: 'competition', id: competitionId }) });

// ---------- temporary access ----------

const endActiveAccess = (tx: Tx, userId: string, competitionId: string) => {
	const a = schema.siteAdminAccess;
	return tx
		.update(a)
		.set({ endedAt: new Date() })
		.where(and(eq(a.userId, userId), eq(a.competitionId, competitionId), isNull(a.endedAt), gt(a.expiresAt, new Date())));
};

/** One active access per admin and competition: a new one replaces the old. Also in an archived or suspended competition. Answers 503 (`BUSY`) when the admin saves with the old one for too long. */
export async function grantAccess(admin: SessionUser, competitionId: string, typedReason: unknown, hours: number) {
	const reason = await reasonAboutCompetition(competitionId, typedReason);
	if (!ACCESS_HOURS.includes(hours as (typeof ACCESS_HOURS)[number])) throw new SiteAdminError('Välj en giltig tid.');
	const grant = async ({ tx }: HeldCompetition) => {
		const expiresAt = new Date(Date.now() + hours * 3600_000);
		await inTime(endActiveAccess(tx, admin.id, competitionId));
		const [row] = await tx.insert(schema.siteAdminAccess).values({ userId: admin.id, competitionId, role: 'organiser', reason, expiresAt }).returning();
		await writeAudit(tx, adminActor(admin, reason), {
			action: 'access.grant',
			targetType: 'competition',
			targetId: competitionId,
			competitionId,
			details: { accessId: row.id, role: 'organiser', hours, expiresAt: expiresAt.toISOString() }
		});
		return row;
	};
	return inCompetition(asSiteAdmin(competitionId, admin), grant, { archived: 'allow' });
}

/** Answers 503 (`BUSY`) when the admin saves with the access for too long. */
export async function endAccess(admin: SessionUser, accessId: string) {
	await db.transaction(async (tx) => {
		const [row] = await inTime(
			tx
				.update(schema.siteAdminAccess)
				.set({ endedAt: new Date() })
				.where(and(eq(schema.siteAdminAccess.id, accessId), eq(schema.siteAdminAccess.userId, admin.id), isNull(schema.siteAdminAccess.endedAt)))
				.returning()
		);
		if (!row) return;
		await writeAudit(tx, adminActor(admin, row.reason), {
			action: 'access.end',
			targetType: 'competition',
			targetId: row.competitionId,
			competitionId: row.competitionId,
			details: { accessId: row.id }
		});
	});
}

export interface AccessNotice {
	id: string;
	adminName: string;
	reason: string;
	grantedAt: Date;
	/** When it ended or will end. */
	until: Date;
	active: boolean;
}

/** Temporary accesses to a competition in the last `days` days (newest first), for the owners' notice. */
export async function accessNotices(competitionId: string, days = 30): Promise<AccessNotice[]> {
	const rows = await db
		.select({ a: schema.siteAdminAccess, name: schema.appUser.name })
		.from(schema.siteAdminAccess)
		.innerJoin(schema.appUser, eq(schema.appUser.id, schema.siteAdminAccess.userId))
		.where(and(eq(schema.siteAdminAccess.competitionId, competitionId), gt(schema.siteAdminAccess.grantedAt, new Date(Date.now() - days * 86400_000))))
		.orderBy(desc(schema.siteAdminAccess.grantedAt))
		.limit(10);
	const now = Date.now();
	return rows.map(({ a, name }) => {
		const until = a.endedAt && a.endedAt < a.expiresAt ? a.endedAt : a.expiresAt;
		return { id: a.id, adminName: name, reason: a.reason, grantedAt: a.grantedAt, until, active: until.getTime() > now };
	});
}

// ---------- suspension ----------

export async function setCompetitionSuspended(admin: SessionUser, competitionId: string, suspended: boolean, typedReason: unknown) {
	const reason = await reasonAboutCompetition(competitionId, typedReason);
	await inCompetition(
		asSiteAdmin(competitionId, admin),
		async (c) => {
			if (!!c.comp.suspendedAt === suspended) throw new SiteAdminError(suspended ? 'Tävlingen är redan avstängd.' : 'Tävlingen är inte avstängd.');
			await c.tx
				.update(schema.competition)
				.set({ suspendedAt: suspended ? new Date() : null })
				.where(eq(schema.competition.id, c.id));
			await writeAudit(c.tx, adminActor(admin, reason), {
				action: suspended ? 'competition.suspend' : 'competition.unsuspend',
				targetType: 'competition',
				targetId: c.id,
				competitionId: c.id,
				seriesId: c.comp.seriesId
			});
			recordChange(c, 'competition', c.id);
		},
		{ lock: 'alone', archived: 'allow' }
	);
}

/**
 * Has the account alone, and so comes after what the person is saving and before what they save next (lock order:
 * inCompetition.ts). Of two site admins who suspend each other, the last one is refused. Throws SiteAdminError, 404 when
 * `admin` no longer is a site admin, and 503 (`BUSY`).
 */
export async function setUserSuspended(admin: SessionUser, userId: string, suspended: boolean, typedReason: unknown) {
	if (userId === admin.id) throw new SiteAdminError('Du kan inte stänga av dig själv.');
	await db.transaction(async (tx) => {
		for (const id of [admin.id, userId].toSorted()) await inTime(waitForAccount(tx, id, id === userId ? 'alone' : 'share'));
		if (!(await inTime(isSiteAdmin(tx, admin.id)))) notFound();
		const [u] = await inTime(tx.select().from(schema.appUser).where(eq(schema.appUser.id, userId)).for('update'));
		if (!u) throw new SiteAdminError('Användaren finns inte.');
		const reason = needReason(typedReason, { memberNos: [u.memberNo] });
		if (!!u.suspendedAt === suspended) throw new SiteAdminError(suspended ? 'Användaren är redan avstängd.' : 'Användaren är inte avstängd.');
		await tx
			.update(schema.appUser)
			.set({ suspendedAt: suspended ? new Date() : null })
			.where(eq(schema.appUser.id, userId));
		// Revoke every session at once (readSession also refuses suspended users).
		if (suspended) await tx.delete(schema.session).where(eq(schema.session.userId, userId));
		await writeAudit(tx, adminActor(admin, reason), { action: suspended ? 'user.suspend' : 'user.unsuspend', targetType: 'user', targetId: userId });
	});
}

// ---------- personal data ----------

/** "Ta bort personuppgifter" on behalf of the owners (e.g. a GDPR request forwarded by the district). */
export async function anonymiseOnBehalf(admin: SessionUser, competitionId: string, typedReason: unknown) {
	const reason = await reasonAboutCompetition(competitionId, typedReason);
	return anonymiseCompetition(asSiteAdmin(competitionId, admin), adminActor(admin, reason));
}

// ---------- search ----------

export interface CompetitionHit {
	id: string;
	slug: string;
	name: string;
	status: string;
	startDate: string;
	seriesName: string | null;
	suspended: boolean;
	anonymised: boolean;
	patrols: number;
	lastActivity: Date | null;
	owners: string[];
	organisers: string[];
}

function like(q: string) {
	return `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

/** Competitions with their people and activity, for the search list and the detail page. */
export async function competitionHits(where: ReturnType<typeof and> | undefined, limit = 30): Promise<CompetitionHit[]> {
	const comps = await db
		.select({ c: schema.competition, seriesName: schema.series.name })
		.from(schema.competition)
		.leftJoin(schema.series, eq(schema.series.id, schema.competition.seriesId))
		.where(where)
		.orderBy(desc(schema.competition.startDate))
		.limit(limit);
	const ids = comps.map((r) => r.c.id);
	if (!ids.length) return [];
	const [members, patrols, activity] = await Promise.all([
		db
			.select({ cid: schema.competitionMember.competitionId, role: schema.competitionMember.role, name: schema.appUser.name })
			.from(schema.competitionMember)
			.innerJoin(schema.appUser, eq(schema.appUser.id, schema.competitionMember.userId))
			.where(and(inArray(schema.competitionMember.competitionId, ids), inArray(schema.competitionMember.role, ['owner', 'organiser'])))
			.orderBy(schema.appUser.name),
		db
			.select({ cid: schema.patrol.competitionId, n: sql<number>`count(*)::int` })
			.from(schema.patrol)
			.where(inArray(schema.patrol.competitionId, ids))
			.groupBy(schema.patrol.competitionId),
		db
			.select({ cid: schema.changeLog.competitionId, at: sql<string>`max(${schema.changeLog.at})` })
			.from(schema.changeLog)
			.where(inArray(schema.changeLog.competitionId, ids))
			.groupBy(schema.changeLog.competitionId)
	]);
	const pc = new Map(patrols.map((p) => [p.cid, p.n]));
	const act = new Map(activity.map((a) => [a.cid, a.at ? new Date(a.at) : null]));
	return comps.map(({ c, seriesName }) => ({
		id: c.id,
		slug: c.slug,
		name: c.name,
		status: c.status,
		startDate: c.startDate,
		seriesName,
		suspended: !!c.suspendedAt,
		anonymised: !!c.anonymisedAt,
		patrols: pc.get(c.id) ?? 0,
		lastActivity: act.get(c.id) ?? null,
		owners: members.filter((m) => m.cid === c.id && m.role === 'owner').map((m) => m.name),
		organisers: [...new Set(members.filter((m) => m.cid === c.id && m.role === 'organiser').map((m) => m.name))]
	}));
}

export async function search(qRaw: string) {
	const q = qRaw.trim().slice(0, 80);
	if (!q) {
		// Nothing typed: the most recent competitions, so the page is never empty.
		return { competitions: await competitionHits(undefined, 15), series: [], users: [] };
	}
	const p = like(q);
	const competitions = await competitionHits(or(ilike(schema.competition.name, p), ilike(schema.competition.slug, p)));
	const series = await db
		.select({
			id: schema.series.id,
			slug: schema.series.slug,
			name: schema.series.name,
			editions: sql<number>`(select count(*)::int from competition c where c.series_id = ${schema.series.id})`
		})
		.from(schema.series)
		.where(or(ilike(schema.series.name, p), ilike(schema.series.slug, p)))
		.orderBy(schema.series.name)
		.limit(20);
	const users = await db
		.select({
			id: schema.appUser.id,
			name: schema.appUser.name,
			memberNo: schema.appUser.memberNo,
			suspended: sql<boolean>`${schema.appUser.suspendedAt} is not null`,
			siteAdmin: sql<boolean>`exists (select 1 from site_admin a where a.user_id = ${schema.appUser.id})`,
			competitions: sql<number>`(select count(distinct m.competition_id)::int from competition_member m where m.user_id = ${schema.appUser.id})`,
			lastLogin: schema.appUser.lastLoginAt
		})
		.from(schema.appUser)
		.where(or(ilike(schema.appUser.name, p), ilike(schema.appUser.memberNo, p)))
		.orderBy(schema.appUser.name)
		.limit(20);
	return { competitions, series, users };
}

/** Days after the last competition day before an edition that still holds personal data is listed. */
export const PERSONAL_DATA_FOLLOW_UP_DAYS = 30;

/**
 * Editions that ended more than PERSONAL_DATA_FOLLOW_UP_DAYS ago and still hold personal data, by the
 * same check as everywhere else (personalData.ts), oldest first. `patrols` can be 0: then only other
 * data is left, such as volunteers' names. Removal stays manual and owner-only (docs/architecture/05
 * §4); this list is for the operator to follow up. One query.
 */
export async function personalDataOverdue() {
	const left = personalDataLeftSql(sql`c.id`);
	return db.execute<{ slug: string; name: string; status: string; endDate: string; patrols: number; owners: string | null }>(sql`
		select * from (
			select c.slug, c.name, c.status, c.end_date as "endDate", ${left.patrols} as patrols, ${left.other} as other,
				(select string_agg(u.name, ', ' order by u.name) from competition_member cm join app_user u on u.id = cm.user_id
					where cm.competition_id = c.id and cm.role = 'owner') as owners
			from competition c
			where c.anonymised_at is null and c.end_date < (now() at time zone 'Europe/Stockholm')::date - ${PERSONAL_DATA_FOLLOW_UP_DAYS}::int
		) ended
		where patrols > 0 or other
		order by "endDate" asc
	`);
}
