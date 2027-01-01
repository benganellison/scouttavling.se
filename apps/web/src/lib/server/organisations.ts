/**
 * Organisations outside Scoutnet, and who represents them: the only way to add one, and to add or remove somebody who
 * represents it (docs/architecture/04 §10). What they can be chosen for is decided in owningOrganisation.ts, which the
 * gokapp import uses too and so can't need the log.
 *
 * A representative is stored by member number, before or after the person has logged in, and the account is found
 * through the number each time. The audit log can't be changed, so no number may reach it, also not in the reason.
 *
 * Whoever represents an organisation is changed with the account of whoever asks held, then the organisation's row
 * `for update`, and then the accounts of those who represent it `for share` (lock order: owningOrganisation.ts).
 */
import { asc, eq, inArray, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as v from 'valibot';
import { enteredMemberNo, enteredOrgNo, numberInText } from '#lib/identityNumbers.ts';
import { UUID } from '#lib/uuid.ts';
import { db, schema, type Tx } from './db/index.ts';
import { writeAudit, type Actor } from './audit.ts';
import { inTime } from './inCompetition.ts';
import { parseForm, requiredText, type FieldErrors } from './forms.ts';
import { keptReason, noNul } from './keptReason.ts';
import { holdAccount, isSiteAdmin, notFound } from './right.ts';
import { adminActor } from './siteAdmin.ts';
import type { SessionUser } from './auth.ts';

/** A field with a check of its own, which gives the value to store or what to say. */
const entered = <K extends string>(key: K, check: (typed: string) => Record<K, string> | { error: string }) =>
	v.pipe(
		v.optional(v.string(), ''),
		v.rawTransform<string, string>(({ dataset, addIssue, NEVER }) => {
			const r = check(dataset.value);
			if (!('error' in r)) return r[key];
			addIssue({ message: r.error });
			return NEVER;
		})
	);

const AddOrganisation = v.object({
	name: v.pipe(
		requiredText(2, 80, 'Namnet ska vara 2–80 tecken.'),
		noNul,
		// Invisible ones, and those that turn the text round.
		v.check((s) => !/\p{Cf}/u.test(s), 'Namnet innehåller ett osynligt tecken. Skriv det för hand i stället för att klistra in.'),
		v.transform((s) => s.replace(/\s+/g, ' '))
	),
	orgNo: entered('orgNo', enteredOrgNo),
	memberNo: entered('memberNo', enteredMemberNo)
});

/**
 * Adds an organisation with its first representative. With errors, by the form's fields, nothing is saved. Throws 404 when
 * `admin` no longer is a site admin, and 503 when somebody who adds the same number takes too long.
 */
export async function addOrganisation(admin: SessionUser, form: Record<string, unknown>): Promise<{ id: string } | { errors: FieldErrors }> {
	const r = parseForm(AddOrganisation, form);
	const errors: FieldErrors = r.ok ? {} : r.errors;
	// Compared as typed, also when the numbers are refused in their own fields.
	const text = (k: string) => (typeof form[k] === 'string' ? form[k] : '');
	const typed = { orgNo: text('orgNo'), memberNos: [text('memberNo')] };
	const inName = numberInText(text('name'), typed);
	const kept = keptReason(form.reason, typed);
	if (inName) errors.name ??= `Namnet innehåller ${inName}. Ta bort det.`;
	if ('error' in kept) errors.reason = kept.error;
	if (!r.ok || 'error' in kept || Object.keys(errors).length) return { errors };
	const { name, orgNo, memberNo } = r.data;

	return db.transaction(async (tx) => {
		if (!(await inTime(isSiteAdmin(tx, admin.id)))) notFound();
		const [added] = await inTime(
			tx
				.insert(schema.organisation)
				.values({ name, orgNo })
				.onConflictDoNothing({ target: schema.organisation.orgNo })
				.returning({ id: schema.organisation.id })
		);
		if (!added) return { errors: { orgNo: 'Det finns redan en organisation med det numret.' } };
		const [first] = await tx
			.insert(schema.organisationRepresentative)
			.values({ organisationId: added.id, memberNo, addedBy: admin.id })
			.returning({ id: schema.organisationRepresentative.id });
		const [account] = await tx.select({ id: schema.appUser.id }).from(schema.appUser).where(eq(schema.appUser.memberNo, memberNo)).limit(1);
		await writeAudit(tx, adminActor(admin, kept.reason), {
			action: 'organisation.add',
			targetType: 'organisation',
			targetId: added.id,
			details: { representativeId: first.id, ...(account && { userId: account.id }) }
		});
		return added;
	});
}

interface Login {
	name: string | null;
	suspended: boolean;
}
interface Person extends Login {
	rowId: string;
	memberNo: string;
	userId: string | null;
}
const canLogIn = (p: Login) => p.name !== null && !p.suspended;

export interface RepresentativeChanger {
	kind: 'user' | 'site_admin';
	userId: string;
}

async function holdOrganisationFor(by: RepresentativeChanger, tx: Tx, id: string) {
	if (!UUID.test(id)) return null;
	const mayAsk = by.kind === 'site_admin' ? isSiteAdmin : holdAccount;
	if (!(await inTime(mayAsk(tx, by.userId)))) return null;
	const [organisation] = await inTime(tx.select().from(schema.organisation).where(eq(schema.organisation.id, id)).for('update'));
	if (!organisation) return null;
	const r = schema.organisationRepresentative;
	const rows = await tx.select({ rowId: r.id, memberNo: r.memberNo }).from(r).where(eq(r.organisationId, id)).orderBy(asc(r.addedAt), asc(r.id));
	const u = schema.appUser;
	const numbers = rows.map((p) => p.memberNo);
	const accounts = await inTime(
		tx
			.select({ id: u.id, memberNo: u.memberNo, name: u.name, suspendedAt: u.suspendedAt })
			.from(u)
			.where(or(eq(u.id, by.userId), inArray(u.memberNo, numbers)))
			.orderBy(asc(u.id))
			.for('share')
	);
	const self = accounts.find((a) => a.id === by.userId);
	if (!self || (by.kind === 'user' && !numbers.includes(self.memberNo))) return null;
	const people: Person[] = rows.map((p) => {
		const a = accounts.find((x) => x.memberNo === p.memberNo);
		return { ...p, userId: a?.id ?? null, name: a?.name ?? null, suspended: !!a?.suspendedAt };
	});
	return { organisation, people, self };
}
type HeldOrganisation = NonNullable<Awaited<ReturnType<typeof holdOrganisationFor>>>;

function loggedAs(by: RepresentativeChanger, typedReason: unknown, held: HeldOrganisation, typedNo = ''): { actor: Actor } | { error: string } {
	if (by.kind === 'user') return { actor: { kind: 'user', userId: by.userId } };
	const kept = keptReason(typedReason, { memberNos: [typedNo, ...held.people.map((p) => p.memberNo)], orgNo: held.organisation.orgNo });
	return 'error' in kept ? kept : { actor: adminActor({ id: by.userId }, kept.reason) };
}

/** What a change of the representatives ends in. null: there is no such organisation, or the person may not change it. */
export type RepresentativeChange = { message: string; self: boolean } | { errors: FieldErrors } | null;

/** Adds somebody by member number, also before they have logged in. Only a site admin needs a reason. Throws 503 when the organisation is held too long. */
export async function addRepresentative(by: RepresentativeChanger, organisationId: string, typed: string, typedReason: unknown): Promise<RepresentativeChange> {
	return db.transaction(async (tx) => {
		const held = await holdOrganisationFor(by, tx, organisationId);
		if (!held) return null;
		const errors: FieldErrors = {};
		const logged = loggedAs(by, typedReason, held, typed);
		if ('error' in logged) errors.reason = logged.error;
		const entry = enteredMemberNo(typed);
		if ('error' in entry) return { errors: { ...errors, memberNo: entry.error } };
		const { memberNo } = entry;
		const already = held.people.find((p) => p.memberNo === memberNo);
		if (already) errors.memberNo = `${already.name ?? 'Någon med det numret'} företräder redan organisationen.`;
		if ('error' in logged || Object.keys(errors).length) return { errors };

		const [added] = await tx
			.insert(schema.organisationRepresentative)
			.values({ organisationId, memberNo, addedBy: by.userId })
			.returning({ id: schema.organisationRepresentative.id });
		const [account] = await tx
			.select({ id: schema.appUser.id, name: schema.appUser.name })
			.from(schema.appUser)
			.where(eq(schema.appUser.memberNo, memberNo))
			.limit(1);
		await writeAudit(tx, logged.actor, {
			action: 'organisation.representative_add',
			targetType: 'organisation',
			targetId: organisationId,
			details: { representativeId: added.id, ...(account && { userId: account.id }) }
		});
		const message = account
			? `${account.name} företräder nu organisationen.`
			: 'Personen är tillagd. Ingen har loggat in med numret än, så kontrollera att det är rätt.';
		return { message, self: false };
	});
}

/**
 * A representative must leave somebody who can log in, and a site admin somebody and a reason. Throws 503 when the organisation is
 * held too long.
 */
export async function removeRepresentative(
	by: RepresentativeChanger,
	organisationId: string,
	representativeId: string,
	typedReason: unknown
): Promise<RepresentativeChange> {
	return db.transaction(async (tx) => {
		const held = await holdOrganisationFor(by, tx, organisationId);
		if (!held) return null;
		const logged = loggedAs(by, typedReason, held);
		if ('error' in logged) return { errors: { reason: logged.error } };
		const refused = (representative: string) => ({ errors: { representative } });
		const person = held.people.find((p) => p.rowId === representativeId);
		if (!person) return refused('Personen företräder inte längre organisationen.');
		const left = held.people.filter((p) => p !== person);
		if (by.kind === 'user' && !left.some(canLogIn))
			return refused('Du är den enda som kan logga in och företräda organisationen. Någon annan måste kunna det innan du tar bort dig själv.');
		if (!left.length) return refused('Organisationen måste ha minst en företrädare. Lägg till en ny först.');

		await tx.delete(schema.organisationRepresentative).where(eq(schema.organisationRepresentative.id, person.rowId));
		await writeAudit(tx, logged.actor, {
			action: 'organisation.representative_remove',
			targetType: 'organisation',
			targetId: organisationId,
			details: { representativeId: person.rowId, ...(person.userId && { userId: person.userId }) }
		});
		return { message: `${person.name ?? 'Personen'} företräder inte längre organisationen.`, self: person.userId === held.self.id };
	});
}

/** null: somebody can act for the organisation. */
export type WhyNobodyCanAct = 'not logged in' | 'suspended' | null;
function whyNobodyCanAct(people: readonly Login[]): WhyNobodyCanAct {
	if (people.some(canLogIn)) return null;
	return people.some((p) => p.name !== null) ? 'suspended' : 'not logged in';
}

export async function listOrganisations() {
	const [o, r, u] = [schema.organisation, schema.organisationRepresentative, schema.appUser];
	const [organisations, people] = await Promise.all([
		db.select().from(o).orderBy(asc(o.name), asc(o.orgNo)),
		db.select({ organisationId: r.organisationId, name: u.name, suspendedAt: u.suspendedAt }).from(r).leftJoin(u, eq(u.memberNo, r.memberNo))
	]);
	const of = Map.groupBy(people, (p) => p.organisationId);
	return organisations.map((x) => ({
		...x,
		whyNobodyCanAct: whyNobodyCanAct((of.get(x.id) ?? []).map((p) => ({ name: p.name, suspended: !!p.suspendedAt })))
	}));
}

export async function representedBy(userId: string): Promise<{ id: string; name: string }[]> {
	const [o, r, u] = [schema.organisation, schema.organisationRepresentative, schema.appUser];
	return db
		.select({ id: o.id, name: o.name })
		.from(u)
		.innerJoin(r, eq(r.memberNo, u.memberNo))
		.innerJoin(o, eq(o.id, r.organisationId))
		.where(eq(u.id, userId))
		.orderBy(asc(o.name), asc(o.id));
}

export interface Representative extends Login {
	id: string;
	memberNo: string;
	/** null when that account is gone. */
	addedBy: string | null;
	addedAt: Date;
}

/** The organisation and everybody who represents it, or null. */
export async function organisationWithRepresentatives(id: string) {
	if (!UUID.test(id)) return null;
	const [organisation] = await db.select().from(schema.organisation).where(eq(schema.organisation.id, id)).limit(1);
	if (!organisation) return null;
	const r = schema.organisationRepresentative;
	const adder = alias(schema.appUser, 'adder');
	const rows = await db
		.select({
			id: r.id,
			memberNo: r.memberNo,
			name: schema.appUser.name,
			suspendedAt: schema.appUser.suspendedAt,
			addedBy: adder.name,
			addedAt: r.addedAt
		})
		.from(r)
		.leftJoin(schema.appUser, eq(schema.appUser.memberNo, r.memberNo))
		.leftJoin(adder, eq(adder.id, r.addedBy))
		.where(eq(r.organisationId, id))
		.orderBy(asc(r.addedAt), asc(r.id));
	const representatives: Representative[] = rows.map(({ suspendedAt, ...p }) => ({ ...p, suspended: !!suspendedAt }));
	return { organisation: { ...organisation, whyNobodyCanAct: whyNobodyCanAct(representatives) }, representatives };
}
