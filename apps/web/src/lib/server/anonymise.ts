import { and, count, eq, isNotNull, isNull } from 'drizzle-orm';
import { db, schema, type Queryable } from './db/index.ts';
import { inCompetition, recordChange } from './inCompetition.ts';
import type { Right } from './right.ts';
import { sha256 } from './auth.ts';
import { writeAudit, type Actor } from './audit.ts';
import { patrolHoldsContact, personalDataLeftIn, removePersonalData, type PersonalDataLeft } from './personalData.ts';

/**
 * "Ta bort personuppgifter" for a CLOSED edition (manual only). What is personal, and how each item is
 * removed, is the list in personalData.ts. Patrol number, name, kår, class and status stay, as do the
 * points and everything else ranking reads, so results are identical before and after (tested in
 * anonymise.db.test.ts). Removed patrols are in no results, and are deleted altogether.
 */

/** Is any personal data left? Owners' memberships and the audit log do not count. */
export const personalDataLeft = (competitionId: string): Promise<PersonalDataLeft> => personalDataLeftIn(db, competitionId);

/** How much of what is deleted was removed before. Members of removed patrols go with their patrol, and aren't counted. */
async function removedCounts(competitionId: string, q: Queryable) {
	const p = schema.patrolWithRemoved;
	const m = schema.memberWithRemoved;
	const [{ removedMembers }] = await q
		.select({ removedMembers: count() })
		.from(m)
		.innerJoin(p, eq(p.id, m.patrolId))
		.where(and(eq(p.competitionId, competitionId), isNull(p.removedAt), isNotNull(m.removedAt)));
	return { removedPatrols: await q.$count(p, and(eq(p.competitionId, competitionId), isNotNull(p.removedAt))), removedMembers };
}

/** What the confirm page says will be deleted of patrols: with a contact, and members, both also when removed. */
export async function patrolDataCounts(competitionId: string) {
	const p = schema.patrolWithRemoved;
	const m = schema.memberWithRemoved;
	const ofComp = eq(p.competitionId, competitionId);
	const [{ members }] = await db.select({ members: count() }).from(m).innerJoin(p, eq(p.id, m.patrolId)).where(ofComp);
	return { contacts: await db.$count(p, and(ofComp, patrolHoldsContact())), members, ...(await removedCounts(competitionId, db)) };
}

/** Only a closed competition's personal data is removed. */
export class NotClosed extends Error {
	constructor() {
		super('Bara en avslutad tävling kan arkiveras');
	}
}

/**
 * The one way to remove personal data: checks that the edition is closed, removes, marks it as archived
 * and logs `actor` in audit_log, all in one transaction. The audit row keeps only ids, the action and
 * the reason.
 *
 * Safe to run again: when nothing is left it changes nothing and logs nothing (`changed` false), and
 * data that has come since, such as from a restored backup, is removed and logged like the first time.
 * It holds the competition alone: one run at a time, and nothing else is saved at the same time.
 */
export async function anonymiseCompetition(right: Right, actor: Actor): Promise<{ patrols: number; changed: boolean }> {
	return inCompetition(
		right,
		async (c) => {
			const { tx, comp } = c;
			if (comp.status !== 'closed') throw new NotClosed();
			const p = schema.patrolWithRemoved;
			const patrols = await tx.$count(p, and(eq(p.competitionId, c.id), isNull(p.removedAt)));
			if (comp.anonymisedAt) {
				const left = await personalDataLeftIn(tx, c.id);
				if (!left.patrols && !left.other) return { patrols, changed: false };
			}

			const removed = await removedCounts(c.id, tx);
			await removePersonalData(tx, c.id);
			await tx.update(schema.competition).set({ anonymisedAt: new Date(), registrationOpen: false }).where(eq(schema.competition.id, c.id));
			recordChange(c, 'competition', c.id);
			await writeAudit(tx, actor, {
				action: 'competition.anonymise',
				targetType: 'competition',
				targetId: c.id,
				competitionId: c.id,
				seriesId: comp.seriesId,
				details: { patrols, ...removed }
			});
			return { patrols, changed: true };
		},
		{ lock: 'alone', archived: 'allow' }
	);
}

/** The archived edition an old /m or /folj link belonged to, or null. */
export async function retiredLinkCompetition(tokenHash: string) {
	const [row] = await db
		.select({ slug: schema.competition.slug })
		.from(schema.retiredLink)
		.innerJoin(schema.competition, eq(schema.competition.id, schema.retiredLink.competitionId))
		.where(eq(schema.retiredLink.tokenHash, tokenHash))
		.limit(1);
	return row?.slug ?? null;
}

/** Where an old /m or /folj link of an archived edition should go ("/arkiverad/<slug>"), or null. */
export async function archivedLinkTarget(token: string): Promise<string | null> {
	if (!/^[A-Za-z0-9_-]{16,64}$/.test(token)) return null;
	const slug = await retiredLinkCompetition(await sha256(token));
	return slug ? `/arkiverad/${slug}` : null;
}
