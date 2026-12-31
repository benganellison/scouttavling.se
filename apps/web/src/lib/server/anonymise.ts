import { and, count, eq, isNotNull, isNull } from 'drizzle-orm';
import { db, schema } from './db/index.ts';
import { recordChange } from './changes.ts';
import { sha256 } from './auth.ts';
import { writeAudit, type Actor } from './audit.ts';
import { personalDataLeftIn, removePersonalData, type PersonalDataLeft } from './personalData.ts';

/**
 * "Ta bort personuppgifter" for a CLOSED edition (manual only). What is personal, and how each item is
 * removed, is the list in personalData.ts. Patrol number, name, kår, class and status stay, as do the
 * points and everything else ranking reads, so results are identical before and after (tested in
 * anonymise.db.test.ts). Removed patrols are in no results, and are deleted altogether.
 */

/** Is any personal data left? Owners' memberships and the audit log do not count. */
export const personalDataLeft = (competitionId: string): Promise<PersonalDataLeft> => personalDataLeftIn(db, competitionId);

/**
 * The one way to remove personal data: checks that the edition is closed, removes, marks it as archived
 * and logs `actor` in audit_log, all in one transaction. The audit row keeps only ids, the action and
 * the reason.
 *
 * Safe to run again: when nothing is left it changes nothing and logs nothing (`changed` false), and
 * data that has come since, such as from a restored backup, is removed and logged like the first time.
 */
export async function anonymiseCompetition(competitionId: string, actor: Actor): Promise<{ patrols: number; changed: boolean }> {
	return db.transaction(async (tx) => {
		// Locked: a second run waits here, and nothing new can be added to the competition meanwhile.
		const [comp] = await tx.select().from(schema.competition).where(eq(schema.competition.id, competitionId)).for('update');
		if (!comp) throw new Error('Tävlingen finns inte');
		if (comp.status !== 'closed') throw new Error('Bara en avslutad tävling kan arkiveras');
		const p = schema.patrolWithRemoved;
		const m = schema.memberWithRemoved;
		const ofComp = eq(p.competitionId, competitionId);
		const patrols = await tx.$count(p, and(ofComp, isNull(p.removedAt)));
		if (comp.anonymisedAt) {
			const left = await personalDataLeftIn(tx, competitionId);
			if (!left.patrols && !left.other) return { patrols, changed: false };
		}

		const removedPatrols = await tx.$count(p, and(ofComp, isNotNull(p.removedAt)));
		// Those of removed patrols are counted with their patrol.
		const [{ removedMembers }] = await tx
			.select({ removedMembers: count() })
			.from(m)
			.innerJoin(p, eq(p.id, m.patrolId))
			.where(and(ofComp, isNull(p.removedAt), isNotNull(m.removedAt)));

		await removePersonalData(tx, competitionId);
		await tx.update(schema.competition).set({ anonymisedAt: new Date(), registrationOpen: false }).where(eq(schema.competition.id, competitionId));
		await recordChange(tx, competitionId, 'competition', competitionId);
		await writeAudit(tx, actor, {
			action: 'competition.anonymise',
			targetType: 'competition',
			targetId: competitionId,
			competitionId,
			seriesId: comp.seriesId,
			details: { patrols, removedPatrols, removedMembers }
		});
		return { patrols, changed: true };
	});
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
