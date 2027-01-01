/**
 * Organisations outside Scoutnet, and who represents them: the only way to add one, and to add or remove somebody who
 * represents it (docs/architecture/04 §10). What they can be chosen for is decided in owningOrganisation.ts, which the
 * gokapp import uses too and so can't need the log.
 *
 * A representative is stored by member number, before or after the person has logged in, and the account is found
 * through the number each time. The audit log can't be changed, so no number may reach it, also not in the reason.
 *
 * Whoever represents an organisation is changed with its row held `for update`, and then the accounts of those who
 * represent it `for share` (lock order: owningOrganisation.ts). Whether the actor may do it is checked after that.
 */
import { asc, eq, inArray, or } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import * as v from 'valibot';
import { enteredMemberNo, enteredOrgNo, numberInText } from '#lib/identityNumbers.ts';
import { UUID } from '#lib/uuid.ts';
import { db, schema, type Tx } from './db/index.ts';
import { reasonError, writeAudit, type Actor } from './audit.ts';
import { inTime } from './inCompetition.ts';
import { checkField, parseForm, requiredText, type FieldErrors } from './forms.ts';
import { adminActor } from './siteAdmin.ts';
import type { SessionUser } from './auth.ts';

/** A NUL: PostgreSQL can't store it, and would answer with an error. */
const noNul = v.check<string, string>((s) => !s.includes('\0'), 'Texten innehåller ett tecken som inte går att spara.');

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

const reason = v.pipe(
	v.optional(v.string(), ''),
	v.trim(),
	v.check(
		(s) => !reasonError(s),
		(issue) => reasonError(issue.input)!
	),
	noNul
);
const numberInReason = (what: string) => `Anledningen innehåller ${what}. Ta bort det, för anledningen sparas för alltid.`;

const AddOrganisation = v.object({
	name: v.pipe(
		requiredText(2, 80, 'Namnet ska vara 2–80 tecken.'),
		noNul,
		// Invisible ones, and those that turn the text round.
		v.check((s) => !/\p{Cf}/u.test(s), 'Namnet innehåller ett osynligt tecken. Skriv det för hand i stället för att klistra in.'),
		v.transform((s) => s.replace(/\s+/g, ' '))
	),
	orgNo: entered('orgNo', enteredOrgNo),
	memberNo: entered('memberNo', enteredMemberNo),
	reason
});

/** Adds an organisation with its first representative. With errors, by the form's fields, nothing is saved. */
export async function addOrganisation(admin: SessionUser, form: Record<string, unknown>): Promise<{ id: string } | { errors: FieldErrors }> {
	const r = parseForm(AddOrganisation, form);
	const errors: FieldErrors = r.ok ? {} : r.errors;
	// Compared as typed, also when the numbers are refused in their own fields.
	const text = (k: string) => (typeof form[k] === 'string' ? form[k] : '');
	const typed = { orgNo: text('orgNo'), memberNo: text('memberNo') };
	const inName = numberInText(text('name'), typed);
	const inReason = numberInText(text('reason'), typed);
	if (inName) errors.name ??= `Namnet innehåller ${inName}. Ta bort det.`;
	if (inReason) errors.reason ??= numberInReason(inReason);
	if (!r.ok || Object.keys(errors).length) return { errors };
	const { name, orgNo, memberNo, reason } = r.data;

	return db.transaction(async (tx) => {
		// Waits for somebody who is adding the same number, and then finds it taken, without a database error.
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
		await writeAudit(tx, adminActor(admin, reason), {
			action: 'organisation.add',
			targetType: 'organisation',
			targetId: added.id,
			details: { representativeId: first.id, ...(account && { userId: account.id }) }
		});
		return added;
	});
}

interface Person {
	rowId: string;
	memberNo: string;
	account: { id: string; name: string; suspended: boolean } | null;
}
const canLogIn = (p: Person) => !!p.account && !p.account.suspended;

async function isSiteAdmin(tx: Tx, userId: string): Promise<boolean> {
	const a = schema.siteAdmin;
	return (await tx.select({ id: a.userId }).from(a).where(eq(a.userId, userId)).limit(1)).length > 0;
}

async function holdOrganisationFor(actor: Actor, tx: Tx, id: string) {
	if (!UUID.test(id) || !actor.userId) return null;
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
			.where(or(eq(u.id, actor.userId), inArray(u.memberNo, numbers)))
			.orderBy(asc(u.id))
			.for('share')
	);
	const self = accounts.find((a) => a.id === actor.userId);
	if (!self || self.suspendedAt) return null;
	const mayChange = actor.kind === 'site_admin' ? await isSiteAdmin(tx, self.id) : actor.kind === 'user' && numbers.includes(self.memberNo);
	if (!mayChange) return null;
	const people: Person[] = rows.map((p) => {
		const a = accounts.find((x) => x.memberNo === p.memberNo);
		return { ...p, account: a ? { id: a.id, name: a.name, suspended: !!a.suspendedAt } : null };
	});
	return { organisation, people, self };
}
type HeldOrganisation = NonNullable<Awaited<ReturnType<typeof holdOrganisationFor>>>;

function wrongReason(actor: Actor, held: HeldOrganisation, typedNo = ''): string | null {
	if (actor.kind !== 'site_admin') return null;
	const text = actor.reason ?? '';
	const invalid = checkField(reason, text);
	if (invalid) return invalid;
	const found = [typedNo, ...held.people.map((p) => p.memberNo)]
		.map((memberNo) => numberInText(text, { memberNo, orgNo: held.organisation.orgNo }))
		.find((what) => what);
	return found ? numberInReason(found) : null;
}

/** What a change of the representatives ends in. null: there is no such organisation, or the person may not change it. */
export type RepresentativeChange = { message: string; self: boolean } | { errors: FieldErrors } | null;

/** Adds somebody by member number, also before they have logged in. Throws 503 when the organisation is held too long. */
export async function addRepresentative(actor: Actor, organisationId: string, typed: string): Promise<RepresentativeChange> {
	return db.transaction(async (tx) => {
		const held = await holdOrganisationFor(actor, tx, organisationId);
		if (!held) return null;
		const errors: FieldErrors = {};
		const wrong = wrongReason(actor, held, typed);
		if (wrong) errors.reason = wrong;
		const entry = enteredMemberNo(typed);
		if ('error' in entry) return { errors: { ...errors, memberNo: entry.error } };
		const { memberNo } = entry;
		const already = held.people.find((p) => p.memberNo === memberNo);
		if (already) errors.memberNo = `${already.account?.name ?? 'Någon med det numret'} företräder redan organisationen.`;
		if (Object.keys(errors).length) return { errors };

		const [added] = await tx
			.insert(schema.organisationRepresentative)
			.values({ organisationId, memberNo, addedBy: actor.userId })
			.returning({ id: schema.organisationRepresentative.id });
		const [account] = await tx
			.select({ id: schema.appUser.id, name: schema.appUser.name })
			.from(schema.appUser)
			.where(eq(schema.appUser.memberNo, memberNo))
			.limit(1);
		await writeAudit(tx, actor, {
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
 * A representative must leave somebody who can log in, and a site admin somebody. Throws 503 when the organisation is
 * held too long.
 */
export async function removeRepresentative(actor: Actor, organisationId: string, representativeId: string): Promise<RepresentativeChange> {
	return db.transaction(async (tx) => {
		const held = await holdOrganisationFor(actor, tx, organisationId);
		if (!held) return null;
		const wrong = wrongReason(actor, held);
		if (wrong) return { errors: { reason: wrong } };
		const refused = (representative: string) => ({ errors: { representative } });
		const person = held.people.find((p) => p.rowId === representativeId);
		if (!person) return refused('Personen företräder inte längre organisationen.');
		const left = held.people.filter((p) => p !== person);
		if (actor.kind === 'user' && !left.some(canLogIn))
			return refused('Du är den enda som kan logga in och företräda organisationen. Någon annan måste kunna det innan du tar bort dig själv.');
		if (!left.length) return refused('Organisationen måste ha minst en företrädare. Lägg till en ny först.');

		await tx.delete(schema.organisationRepresentative).where(eq(schema.organisationRepresentative.id, person.rowId));
		await writeAudit(tx, actor, {
			action: 'organisation.representative_remove',
			targetType: 'organisation',
			targetId: organisationId,
			details: { representativeId: person.rowId, ...(person.account && { userId: person.account.id }) }
		});
		return { message: `${person.account?.name ?? 'Personen'} företräder inte längre organisationen.`, self: person.account?.id === held.self.id };
	});
}

/** null: somebody can act for the organisation. */
export type Nobody = 'not logged in' | 'suspended' | null;
function nobodyOf(people: readonly { name: string | null; suspended: boolean }[]): Nobody {
	const loggedIn = people.filter((p) => p.name !== null);
	if (!loggedIn.length) return 'not logged in';
	return loggedIn.every((p) => p.suspended) ? 'suspended' : null;
}

export async function listOrganisations() {
	const [o, r, u] = [schema.organisation, schema.organisationRepresentative, schema.appUser];
	const [organisations, people] = await Promise.all([
		db.select().from(o).orderBy(asc(o.name), asc(o.orgNo)),
		db.select({ organisationId: r.organisationId, name: u.name, suspendedAt: u.suspendedAt }).from(r).leftJoin(u, eq(u.memberNo, r.memberNo))
	]);
	const of = Map.groupBy(people, (p) => p.organisationId);
	return organisations.map((x) => ({ ...x, nobody: nobodyOf((of.get(x.id) ?? []).map((p) => ({ name: p.name, suspended: !!p.suspendedAt }))) }));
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

export interface Representative {
	id: string;
	memberNo: string;
	/** null until somebody has logged in with the number. */
	name: string | null;
	suspended: boolean;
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
	return { organisation: { ...organisation, nobody: nobodyOf(representatives) }, representatives };
}
