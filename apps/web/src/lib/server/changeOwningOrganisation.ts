import { and, desc, eq, isNull, sql } from 'drizzle-orm';
import { writeAudit, type Actor } from './audit.ts';
import { schema, type CompRow, type Queryable } from './db/index.ts';
import { inCompetition, inTime, recordChange, type HeldCompetition } from './inCompetition.ts';
import { CHOOSE_OWNER, chooseOwner, loggedOwner, ownerChoices, ownerKey, type OwnerChoice, type OwnerColumns } from './owningOrganisation.ts';
import { SiteAdminError, adminActor, needReason } from './siteAdmin.ts';
import type { SessionUser } from './auth.ts';

async function ownersWhoCanLogIn(q: Queryable, competitionId: string): Promise<string[]> {
	const { appUser: u, competitionMember: m } = schema;
	const rows = await q
		.select({ id: u.id })
		.from(m)
		.innerJoin(u, eq(u.id, m.userId))
		.where(and(eq(m.competitionId, competitionId), eq(m.role, 'owner'), isNull(u.suspendedAt)))
		.orderBy(sql`${desc(u.lastLoginAt)} nulls last`, u.id);
	return rows.map((r) => r.id);
}

/**
 * Saves nothing: `saveOwner` does, in the same transaction. An `owner` of null means that it stays as it is.
 * `sent` is undefined when the form had no choice to make.
 */
export async function ownerFromSettings(
	c: HeldCompetition<'edit'>,
	userId: string,
	sent: string | undefined
): Promise<{ owner: OwnerColumns | null } | { error: string }> {
	const present = ownerKey(c.comp);
	if (!(await ownersWhoCanLogIn(c.tx, c.id)).includes(userId))
		return sent === undefined || sent === present ? { owner: null } : { error: 'Bara tävlingens ägare kan byta arrangerande organisation.' };
	const owner = await inTime(chooseOwner(c.tx, userId, sent ?? '', c.comp));
	if (owner) return { owner };
	const nothingToChoose = !sent && !present && !(await ownerChoices(c.tx, userId)).length;
	return nothingToChoose ? { owner: null } : { error: CHOOSE_OWNER };
}

/** `owner` comes from `chooseOwner` in the same transaction. A kår's new name is saved, but isn't a change to log. */
export async function saveOwner(c: HeldCompetition<'edit'>, actor: Actor, owner: OwnerColumns): Promise<void> {
	await c.tx.update(schema.competition).set(owner).where(eq(schema.competition.id, c.id));
	if (ownerKey(owner) === ownerKey(c.comp)) return;
	await writeAudit(c.tx, actor, {
		action: 'competition.owning_organisation',
		targetType: 'competition',
		targetId: c.id,
		competitionId: c.id,
		seriesId: c.comp.seriesId,
		details: { from: loggedOwner(c.comp), to: loggedOwner(owner) }
	});
}

/** What at least one of the competition's owners can choose, and the present one. */
export async function choicesOnBehalf(q: Queryable, comp: CompRow): Promise<OwnerChoice[]> {
	return ownerChoices(q, await ownersWhoCanLogIn(q, comp.id), comp);
}

/** Throws SiteAdminError when the reason or the choice is refused, and what `inCompetition` throws. */
export async function changeOwnerOnBehalf(admin: SessionUser, competitionId: string, sent: string, reason: string): Promise<void> {
	needReason(reason);
	await inCompetition(
		competitionId,
		async (c) => {
			if (sent && sent === ownerKey(c.comp)) throw new SiteAdminError('Tävlingen har redan den organisationen. Välj en annan.');
			const owner = await inTime(chooseOwner(c.tx, await ownersWhoCanLogIn(c.tx, c.id), sent, c.comp));
			if (!owner) throw new SiteAdminError(CHOOSE_OWNER);
			await saveOwner(c, adminActor(admin, reason), owner);
			recordChange(c, 'competition', c.id);
		},
		{ lock: 'edit' }
	);
}
