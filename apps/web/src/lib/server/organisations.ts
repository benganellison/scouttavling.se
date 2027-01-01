/**
 * Organisations outside Scoutnet, and who represents them: the only way to add one (docs/architecture/04 §10). What
 * they can be chosen for is decided in owningOrganisation.ts, which the gokapp import uses too and so can't need the log.
 *
 * A representative is stored by member number, before or after the person has logged in, and the account is found
 * through the number each time. The audit log can't be changed, so no number may reach it, also not in the reason.
 */
import { asc, eq } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as v from 'valibot';
import { enteredMemberNo, enteredOrgNo, numberInText } from '#lib/identityNumbers.ts';
import { db, schema } from './db/index.ts';
import { reasonError, writeAudit } from './audit.ts';
import { parseForm, requiredText, type FieldErrors } from './forms.ts';
import { adminActor } from './siteAdmin.ts';
import type { SessionUser } from './auth.ts';

/** PostgreSQL can't store it, and would answer with an error. */
const noNul = v.check<string, string>((s) => !s.includes('\0'), 'Texten innehåller ett tecken som inte går att spara.');

const AddOrganisation = v.object({
	name: v.pipe(
		requiredText(2, 80, 'Namnet ska vara 2–80 tecken.'),
		noNul,
		v.transform((s) => s.replace(/\s+/g, ' '))
	),
	orgNo: v.optional(v.string(), ''),
	memberNo: v.optional(v.string(), ''),
	reason: v.pipe(v.optional(v.string(), ''), v.trim(), noNul)
});

const NUMBER_IN_NAME = 'Skriv inte medlemsnummer eller andra långa nummer i namnet.';
const NUMBER_IN_REASON = 'Skriv inte medlemsnummer eller andra långa nummer här. Anledningen sparas för alltid.';

/** Adds an organisation with its first representative. With errors, by the form's fields, nothing is saved. */
export async function addOrganisation(admin: SessionUser, form: Record<string, unknown>): Promise<{ id: string } | { errors: FieldErrors }> {
	const text = (k: string) => (typeof form[k] === 'string' ? form[k] : '');
	const typed = { orgNo: text('orgNo'), memberNo: text('memberNo') };
	const r = parseForm(AddOrganisation, form);
	const errors: FieldErrors = r.ok ? {} : r.errors;
	const org = enteredOrgNo(typed.orgNo);
	const representative = enteredMemberNo(typed.memberNo);
	const noReason = reasonError(text('reason'));
	if ('error' in org) errors.orgNo = org.error;
	if ('error' in representative) errors.memberNo = representative.error;
	if (noReason) errors.reason ??= noReason;
	if (numberInText(text('name'), typed)) errors.name ??= NUMBER_IN_NAME;
	if (numberInText(text('reason'), typed)) errors.reason ??= NUMBER_IN_REASON;
	if (!r.ok || 'error' in org || 'error' in representative || Object.keys(errors).length) return { errors };

	return db.transaction(async (tx) => {
		// Waits for somebody who is adding the same number, and then finds it taken, without a database error.
		const [added] = await tx
			.insert(schema.organisation)
			.values({ name: r.data.name, orgNo: org.orgNo })
			.onConflictDoNothing({ target: schema.organisation.orgNo })
			.returning({ id: schema.organisation.id });
		if (!added) return { errors: { orgNo: 'Det finns redan en organisation med det numret.' } };
		const [first] = await tx
			.insert(schema.organisationRepresentative)
			.values({ organisationId: added.id, memberNo: representative.memberNo, addedBy: admin.id })
			.returning({ id: schema.organisationRepresentative.id });
		const [account] = await tx.select({ id: schema.appUser.id }).from(schema.appUser).where(eq(schema.appUser.memberNo, representative.memberNo)).limit(1);
		await writeAudit(tx, adminActor(admin, r.data.reason), {
			action: 'organisation.add',
			targetType: 'organisation',
			targetId: added.id,
			details: { representativeId: first.id, ...(account && { userId: account.id }) }
		});
		return added;
	});
}

export function listOrganisations() {
	return db
		.select({ id: schema.organisation.id, name: schema.organisation.name, orgNo: schema.organisation.orgNo, createdAt: schema.organisation.createdAt })
		.from(schema.organisation)
		.orderBy(asc(schema.organisation.name), asc(schema.organisation.orgNo));
}

export interface Representative {
	id: string;
	memberNo: string;
	/** null until somebody has logged in with the number. */
	name: string | null;
	/** null when that account is gone. */
	addedBy: string | null;
	addedAt: Date;
}

/** The organisation and everybody who represents it, or null. `id` must be a UUID. */
export async function organisationWithRepresentatives(id: string) {
	const [organisation] = await db.select().from(schema.organisation).where(eq(schema.organisation.id, id)).limit(1);
	if (!organisation) return null;
	const r = schema.organisationRepresentative;
	const adder = alias(schema.appUser, 'adder');
	const representatives: Representative[] = await db
		.select({ id: r.id, memberNo: r.memberNo, name: schema.appUser.name, addedBy: adder.name, addedAt: r.addedAt })
		.from(r)
		.leftJoin(schema.appUser, eq(schema.appUser.memberNo, r.memberNo))
		.leftJoin(adder, eq(adder.id, r.addedBy))
		.where(eq(r.organisationId, id))
		.orderBy(asc(r.addedAt), asc(r.id));
	return { organisation, representatives };
}
