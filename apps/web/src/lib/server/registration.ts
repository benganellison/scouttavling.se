/**
 * Public registration, manage links (/m/<token>) and follow links (/folj/<token>).
 *
 * Tokens are 128-bit random base64url. Only SHA-256 hashes are stored; the
 * follow token is additionally stored AES-GCM encrypted so the manage page can
 * show the follow link again (same scheme as invite.secret_enc, own key context).
 */
import { and, asc, eq, sql } from 'drizzle-orm';
import { takesSpot } from '@scouttavling/domain';
import { dev } from '$app/env';
import { db, schema, type CompRow } from './db/index.ts';
import { randomToken, sha256 } from './auth.ts';
import { patrolColumnsWithRemoved } from './contact.ts';
import { inCompetition, lockPatrols } from './inCompetition.ts';
import { withoutAccount } from './right.ts';
import { TrackGone, createPatrol, spotCount, updatePatrol, type SavedBy } from './patrols.ts';
import { patrolsWhere } from './patrolStatus.ts';
import { RateLimiter } from './rateLimit.ts';
import { matchMembers } from '#lib/patrolLeader.ts';
import { CONTACT_DETAILS, registrationWindow, type ContactDetail, type ManageData, type RegistrationData } from '#lib/registration/rules.ts';
import { todayIso } from '#lib/time.ts';
import { trackColors } from '#lib/brand/colors.ts';
import { classColorTemplate } from './assets.ts';
import { seal, unseal } from './sealed.ts';

export type PatrolRow = typeof schema.patrol.$inferSelect;

const FOLLOW_KEY_CONTEXT = 'scouttavling.follow-token.v1';
const TOKEN_RE = /^[A-Za-z0-9_-]{22}$/;

/** 10 registrations per IP and hour (generous in dev so e2e reruns don't lock you out). */
export const registerLimiter = new RateLimiter(dev ? 200 : 10, 3600_000);
/** Unknown-token lookups per IP (enumeration guard). */
export const missLimiter = new RateLimiter(30, 600_000);

export { publicOrigin } from './origin.ts';

export { qrSvg } from './qr.ts';

/** The contact has no account. */
const BY_CONTACT: SavedBy = { via: 'manage_link', userId: null };

export const encryptToken = (patrolCodeKey: string, token: string) => seal(patrolCodeKey, FOLLOW_KEY_CONTEXT, token);
export const decryptToken = (patrolCodeKey: string, enc: string | null) => unseal(patrolCodeKey, FOLLOW_KEY_CONTEXT, enc);

// ---------- competition ----------

export async function competitionBySlug(slug: string): Promise<CompRow | null> {
	const [c] = await db.select().from(schema.competition).where(eq(schema.competition.slug, slug)).limit(1);
	return c ?? null;
}

export async function isMember(competitionId: string, userId: string | undefined): Promise<boolean> {
	if (!userId) return false;
	const rows = await db
		.select({ role: schema.competitionMember.role })
		.from(schema.competitionMember)
		.where(and(eq(schema.competitionMember.competitionId, competitionId), eq(schema.competitionMember.userId, userId)))
		.limit(1);
	return rows.length > 0;
}

export function windowFor(comp: CompRow, patrolCount: number, now = new Date()) {
	const today = todayIso(now);
	return {
		today,
		...registrationWindow({
			status: comp.status,
			registrationOpen: comp.registrationOpen,
			registrationOpensOn: comp.registrationOpensOn,
			registrationClosesOn: comp.registrationClosesOn,
			endDate: comp.endDate,
			maxPatrols: comp.maxPatrols,
			patrolCount,
			today
		})
	};
}

export async function tracksWithCounts(competitionId: string) {
	const [tracks, counts] = await Promise.all([
		db
			.select({ id: schema.track.id, name: schema.track.name, color: schema.track.color })
			.from(schema.track)
			.where(eq(schema.track.competitionId, competitionId))
			.orderBy(asc(schema.track.sort)),
		db
			.select({ trackId: schema.patrol.trackId, n: sql<number>`count(*)::int` })
			.from(schema.patrol)
			.where(and(eq(schema.patrol.competitionId, competitionId), patrolsWhere(takesSpot)))
			.groupBy(schema.patrol.trackId)
	]);
	const by = new Map(counts.map((c) => [c.trackId, c.n]));
	const colors = trackColors(tracks, await classColorTemplate(competitionId));
	return tracks.map((t) => ({ ...t, color: colors[t.id], patrols: by.get(t.id) ?? 0 }));
}

// ---------- registration ----------

export type RegisterResult = { ok: true; number: number; manageToken: string; followToken: string } | { ok: false; reason: 'closed' | 'full' | 'track' };

/**
 * Creates the patrol in one transaction. One at a time in the competition (the lock `edit`), so the
 * window/max check and the next number hold when it is saved. `track`: the competition no longer has the class.
 */
export async function registerPatrol(compId: string, data: RegistrationData): Promise<RegisterResult> {
	const manageToken = randomToken(16);
	const followToken = randomToken(16);
	return inCompetition(
		withoutAccount(compId),
		async (c) => {
			const w = windowFor(c.comp, await spotCount(c.id, c.tx));
			if (w.state === 'full') return { ok: false, reason: 'full' } as const;
			if (w.state !== 'open') return { ok: false, reason: 'closed' } as const;
			const { patrolName, ...rest } = data;
			const { number } = await createPatrol(
				c,
				{
					...rest,
					name: patrolName,
					links: {
						manageTokenHash: await sha256(manageToken),
						followTokenHash: await sha256(followToken),
						followTokenEnc: await encryptToken(c.comp.patrolCodeKey, followToken)
					}
				},
				BY_CONTACT
			);
			return { ok: true, number, manageToken, followToken } as const;
		},
		{ lock: 'edit' }
	).catch((e: unknown) => {
		if (e instanceof TrackGone) return { ok: false, reason: 'track' } as const;
		throw e;
	});
}

// ---------- token lookups ----------

/** Also a removed patrol's (`removedAt`): the caller must tell its link from an unknown one, and say nothing about it. See refuseIfRemoved. */
async function byHash(column: 'manageTokenHash' | 'followTokenHash', token: string) {
	if (!TOKEN_RE.test(token)) return null;
	const [row] = await db
		.select({ patrol: patrolColumnsWithRemoved, comp: schema.competition })
		.from(schema.patrolWithRemoved)
		.innerJoin(schema.competition, eq(schema.competition.id, schema.patrolWithRemoved.competitionId))
		.where(eq(schema.patrolWithRemoved[column], await sha256(token)))
		.limit(1);
	return row ?? null;
}

export const patrolByManageToken = (token: string) => byHash('manageTokenHash', token);
export const patrolByFollowToken = (token: string) => byHash('followTokenHash', token);

export type UpdateResult =
	/** `check`: somebody else is now patrol leader and thereby the contact, and these details are still the former contact's. */
	| { ok: true; check: ContactDetail[] }
	/** The patrol has a patrol leader, and the change would leave it without. */
	| { ok: false; reason: 'leader' }
	/** The organiser has removed the patrol. */
	| { ok: false; reason: 'removed' };

/** The contact's own changes. The form has names only, so members' kår (from an import) is not mentioned. */
export async function updateRegistration(compId: string, patrolId: string, data: ManageData): Promise<UpdateResult> {
	return inCompetition(withoutAccount(compId), async (c) => {
		await lockPatrols(c, [patrolId]);
		const contact = async () => {
			const [p] = await c.tx
				.select({ isLeader: schema.patrol.contactIsLeader, phone: schema.patrol.contactPhone, email: schema.patrol.contactEmail })
				.from(schema.patrol)
				.where(eq(schema.patrol.id, patrolId));
			return p;
		};
		const before = await contact();
		if (!before) return { ok: false, reason: 'removed' } as const;
		const members = await c.tx.select().from(schema.member).where(eq(schema.member.patrolId, patrolId));
		const leader = members.find((m) => m.isLeader);
		const next = data.members.findIndex((m) => m.isLeader);
		if (leader && next < 0) return { ok: false, reason: 'leader' } as const;
		const replaced = leader !== undefined && before.isLeader && data.contactIsLeader && matchMembers(data.members, members)[next].old?.id !== leader.id;
		if (!(await updatePatrol(c, patrolId, data, BY_CONTACT))) throw new Error('The patrol is gone');
		if (!replaced) return { ok: true, check: [] };
		const after = await contact();
		return { ok: true, check: CONTACT_DETAILS.filter((d) => before[d] === after[d]) };
	});
}

export const NO_STORE = { 'cache-control': 'private, no-store', 'x-robots-tag': 'noindex, nofollow' };
