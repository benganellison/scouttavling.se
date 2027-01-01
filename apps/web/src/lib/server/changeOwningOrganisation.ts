import { and, eq, isNull } from 'drizzle-orm';
import { writeAudit, type Actor } from './audit.ts';
import { schema, type CompRow, type Queryable } from './db/index.ts';
import { inCompetition, inTime, recordChange, type HeldCompetition } from './inCompetition.ts';
import { CHOOSE_OWNER, chooseOwner, holdChosen, loggedOwner, ownerChoices, ownerKey, type OwnerChoice, type OwnerColumns } from './owningOrganisation.ts';
import { wrongReason } from './keptReason.ts';
import { SiteAdminError, adminActor, isSiteAdmin, notFound } from './siteAdmin.ts';
import type { SessionUser } from './auth.ts';

function ownersWhoCanLogIn(q: Queryable, competitionId: string) {
	const { appUser: u, competitionMember: m } = schema;
	return q
		.select({ id: u.id })
		.from(m)
		.innerJoin(u, eq(u.id, m.userId))
		.where(and(eq(m.competitionId, competitionId), eq(m.role, 'owner'), isNull(u.suspendedAt)));
}
const idsOf = (rows: { id: string }[]) => rows.map((r) => r.id);

async function holdChosenAndOwners(c: HeldCompetition<'edit'>, sent: string) {
	const chosen = await holdChosen(c.tx, sent, c.comp);
	const owners = idsOf(await ownersWhoCanLogIn(c.tx, c.id).orderBy(schema.appUser.id).for('share', { of: schema.appUser }));
	return { chosen, owners };
}

/**
 * Saves nothing: `saveOwner` does, in the same transaction. An `owner` of null means that it stays as it is.
 * `sent` is undefined when the form had no choice to make. `whenLoaded` is what the page showed as the present one: if
 * that is sent back, nobody has chosen anything, also when somebody else has changed it since.
 */
export async function ownerFromSettings(
	c: HeldCompetition<'edit'>,
	userId: string,
	sent: string | undefined,
	whenLoaded: string | undefined
): Promise<{ owner: OwnerColumns | null } | { error: string }> {
	const present = ownerKey(c.comp);
	const untouchedOnAnOldPage = sent !== undefined && sent === whenLoaded && sent !== present;
	const pageHadNoChoice = sent === undefined && !!present;
	if (untouchedOnAnOldPage || pageHadNoChoice) return { owner: null };
	const { owners } = await inTime(holdChosenAndOwners(c, sent ?? ''));
	if (!owners.includes(userId))
		return sent === undefined || sent === present ? { owner: null } : { error: 'Bara tävlingens ägare kan byta arrangerande organisation.' };
	const owner = await chooseOwner(c.tx, userId, sent ?? '', c.comp);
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
	return ownerChoices(q, idsOf(await ownersWhoCanLogIn(q, comp.id)), comp);
}

async function memberNosIn(c: HeldCompetition): Promise<string[]> {
	const { appUser: u, competitionMember: m } = schema;
	const rows = await c.tx.select({ memberNo: u.memberNo }).from(m).innerJoin(u, eq(u.id, m.userId)).where(eq(m.competitionId, c.id));
	return rows.map((r) => r.memberNo);
}

/**
 * Throws SiteAdminError when the reason or the choice is refused, 404 when the person no longer is a site admin, and
 * what `inCompetition` throws.
 */
export async function changeOwnerOnBehalf(admin: SessionUser, competitionId: string, sent: string, reason: string): Promise<void> {
	await inCompetition(
		competitionId,
		async (c) => {
			const { chosen, owners } = await inTime(holdChosenAndOwners(c, sent));
			if (!(await inTime(isSiteAdmin(c.tx, admin.id)))) notFound();
			const wrong = wrongReason(reason, { memberNos: await memberNosIn(c), orgNo: chosen?.orgNo });
			if (wrong) throw new SiteAdminError(wrong);
			if (sent && sent === ownerKey(c.comp)) throw new SiteAdminError('Tävlingen har redan den organisationen. Välj en annan.');
			const owner = await chooseOwner(c.tx, owners, sent, c.comp);
			if (!owner) throw new SiteAdminError(CHOOSE_OWNER);
			await saveOwner(c, adminActor(admin, reason), owner);
			recordChange(c, 'competition', c.id);
		},
		{ lock: 'edit' }
	);
}
