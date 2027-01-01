/**
 * Self-registration rules (pure; shared by server and client).
 *
 * Privacy: the form never asks for birth data, personnummer or addresses.
 * Members are first + last name only; the contact gives name, mobile and email. One of the members is
 * patrol leader: no phone number is asked for them, unless they are the contact.
 */
import * as v from 'valibot';

// ---------------------------------------------------------------------------
// Registration window
// ---------------------------------------------------------------------------

export type RegistrationState = 'draft' | 'disabled' | 'not_yet' | 'open' | 'full' | 'closed';

export interface WindowInput {
	status: 'draft' | 'live' | 'closed';
	registrationOpen: boolean;
	registrationOpensOn: string | null;
	registrationClosesOn: string | null;
	endDate: string;
	maxPatrols: number | null;
	/** Patrols that take a spot (resigned patrols do not). */
	patrolCount: number;
	/** Today in Sweden, yyyy-mm-dd. */
	today: string;
}

export interface WindowResult {
	state: RegistrationState;
	opensOn: string | null;
	/** Last day to register (inclusive): the close date, or the last competition day. */
	closesOn: string;
	spotsLeft: number | null;
}

export function registrationWindow(i: WindowInput): WindowResult {
	const closesOn = i.registrationClosesOn ?? i.endDate;
	const spotsLeft = i.maxPatrols == null ? null : Math.max(0, i.maxPatrols - i.patrolCount);
	const base = { opensOn: i.registrationOpensOn, closesOn, spotsLeft };
	if (i.status === 'draft') return { ...base, state: 'draft' };
	if (i.status === 'closed') return { ...base, state: 'closed' };
	if (!i.registrationOpen) return { ...base, state: 'disabled' };
	if (i.registrationOpensOn && i.today < i.registrationOpensOn) return { ...base, state: 'not_yet' };
	if (i.today > closesOn) return { ...base, state: 'closed' };
	if (spotsLeft !== null && spotsLeft <= 0) return { ...base, state: 'full' };
	return { ...base, state: 'open' };
}

/** A registered contact may edit members and contact details until registration closes (a full competition still allows edits). */
export const canEditRegistration = (s: RegistrationState) => s === 'open' || s === 'full';

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'maj', 'jun', 'jul', 'aug', 'sep', 'okt', 'nov', 'dec'];

/** "1 feb", or "1 feb 2027" when the year differs from `today`'s. */
export function dayMonth(iso: string, today?: string): string {
	const [y, m, d] = iso.split('-').map(Number);
	const base = `${d} ${MONTHS[m - 1]}`;
	return today && today.slice(0, 4) !== String(y) ? `${base} ${y}` : base;
}

/** Swedish one-liner for the window state (the CTA is shown instead when open). */
export function windowText(w: WindowResult, today: string): string {
	switch (w.state) {
		case 'open':
			return `Anmälan är öppen till och med ${dayMonth(w.closesOn, today)}`;
		case 'not_yet':
			return `Anmälan öppnar ${dayMonth(w.opensOn!, today)}`;
		case 'full':
			return 'Tävlingen är fullbokad';
		case 'draft':
			return 'Tävlingen är inte publicerad ännu';
		case 'disabled':
		case 'closed':
			return 'Anmälan är stängd';
	}
}

// ---------------------------------------------------------------------------
// Form validation
// ---------------------------------------------------------------------------

export const MAX_MEMBERS = 12;

const text = (min: number, max: number, msg: string) => v.pipe(v.string(), v.trim(), v.minLength(min, msg), v.maxLength(max, `Högst ${max} tecken`));

/** Swedish or international mobile: 7–15 digits, spaces, dashes and a leading + allowed. */
const PHONE = /^\+?[0-9][0-9 -]{5,18}[0-9]$/;

export const MemberSchema = v.object({
	/** Which member the row was when the form was opened (patrols.ts checks that it is one of the patrol's). */
	id: v.optional(v.string()),
	firstName: text(1, 40, 'Skriv förnamn'),
	lastName: text(1, 40, 'Skriv efternamn'),
	isLeader: v.boolean()
});

export const ContactSchema = v.object({
	contactName: text(2, 80, 'Skriv kontaktpersonens namn'),
	contactPhone: v.pipe(
		v.string(),
		v.trim(),
		v.regex(PHONE, 'Skriv ett mobilnummer, t.ex. 070-123 45 67'),
		v.check((s) => s.replace(/\D/g, '').length >= 7 && s.replace(/\D/g, '').length <= 15, 'Skriv ett mobilnummer, t.ex. 070-123 45 67')
	),
	contactEmail: v.pipe(v.string(), v.trim(), v.toLowerCase(), v.maxLength(120, 'Högst 120 tecken'), v.email('Skriv en giltig e-postadress'))
});

const MembersSchema = v.pipe(
	v.array(MemberSchema),
	v.minLength(1, 'Lägg till minst en scout'),
	v.maxLength(MAX_MEMBERS, `Högst ${MAX_MEMBERS} scouter per patrull`)
);

/** The contact as posted: without a name when they are the patrol leader. */
const contactFields = (isLeader: boolean) => ({
	...ContactSchema.entries,
	contactName: isLeader
		? v.pipe(
				v.string(),
				v.transform(() => '')
			)
		: ContactSchema.entries.contactName,
	contactIsLeader: v.boolean()
});

const registrationSchema = (contactIsLeader: boolean) =>
	v.object({
		patrolName: text(2, 40, 'Skriv patrullens namn (minst 2 tecken)'),
		troop: text(2, 80, 'Skriv vilken kår ni kommer från'),
		trackId: v.pipe(v.string(), v.uuid(TRACK_MISSING)),
		members: MembersSchema,
		...contactFields(contactIsLeader)
	});

const manageSchema = (contactIsLeader: boolean) => v.object({ members: MembersSchema, ...contactFields(contactIsLeader) });

export type RegistrationData = v.InferOutput<ReturnType<typeof registrationSchema>>;
export type ManageData = v.InferOutput<ReturnType<typeof manageSchema>>;
export type FormErrors = Record<string, string>;

/** What a new contact takes over from the former one unless it is changed. */
export const CONTACT_DETAILS = ['phone', 'email'] as const;
export type ContactDetail = (typeof CONTACT_DETAILS)[number];

/** For a patrol whose contact is now `name`, with details that are still the former contact's. */
export function contactNotice(name: string, left: readonly ContactDetail[]): string {
	const [what, it] = left.length > 1 ? ['Mobilnumret och e-postadressen', 'de'] : left[0] === 'phone' ? ['Mobilnumret', 'det'] : ['E-postadressen', 'den'];
	return `Kontaktpersonen är nu ${name}. ${what} är kvar från den förra kontaktpersonen. Kontrollera att ${it} stämmer.`;
}

export const TRACK_MISSING = 'Välj en klass';
/** The class that was chosen has been deleted. */
export const TRACK_GONE = 'Välj en annan klass: den här finns inte längre.';
export const LEADER_MISSING = 'Välj vem av scouterna som är patrulledare';

export interface RawMember {
	id?: string;
	firstName: string;
	lastName: string;
	isLeader: boolean;
}

export interface RawRegistration {
	patrolName: string;
	troop: string;
	trackId: string;
	members: RawMember[];
	/** "Samma som patrulledare". */
	contactIsLeader: boolean;
	contactName: string;
	contactPhone: string;
	contactEmail: string;
}

/** Is the row in a posted member list marked as patrol leader? The radio button's value is the row's place in the list. */
export const isLeaderRow = (f: FormData, i: number) => f.get('leader') === String(i);

/** Reads the form (members as repeated `memberId`/`firstName`/`lastName` fields; fully blank rows are dropped). */
export function readForm(f: FormData): RawRegistration {
	const s = (k: string) => String(f.get(k) ?? '');
	const ids = f.getAll('memberId').map(String);
	const first = f.getAll('firstName').map(String);
	const last = f.getAll('lastName').map(String);
	return {
		patrolName: s('patrolName'),
		troop: s('troop'),
		trackId: s('trackId'),
		members: first
			.map((fn, i) => ({ ...(ids[i] ? { id: ids[i] } : {}), firstName: fn, lastName: last[i] ?? '', isLeader: isLeaderRow(f, i) }))
			.filter((m) => m.firstName.trim() || m.lastName.trim()),
		contactIsLeader: f.get('contactIsLeader') === 'on',
		contactName: s('contactName'),
		contactPhone: s('contactPhone'),
		contactEmail: s('contactEmail')
	};
}

function flatten(issues: v.BaseIssue<unknown>[]): FormErrors {
	const errors: FormErrors = {};
	for (const issue of issues) {
		const path = (issue.path ?? []).map((p) => String(p.key));
		// members.2.firstName → member_2_firstName; members (array) → members
		const key = path[0] === 'members' && path.length === 3 ? `member_${path[1]}_${path[2]}` : (path[0] ?? 'form');
		errors[key] ??= issue.message;
	}
	return errors;
}

/** Not when there are no scouts to choose among: that is an error of its own. */
const leaderMissing = (raw: RawRegistration) => raw.members.length > 0 && !raw.members.some((m) => m.isLeader);

export function validateRegistration(raw: RawRegistration, trackIds: string[]): { ok: true; data: RegistrationData } | { ok: false; errors: FormErrors } {
	const r = v.safeParse(registrationSchema(raw.contactIsLeader), raw);
	const errors = r.success ? {} : flatten(r.issues);
	if (leaderMissing(raw)) errors.leader = LEADER_MISSING;
	if (!errors.trackId && !trackIds.includes(raw.trackId)) errors.trackId = TRACK_GONE;
	if (!r.success || Object.keys(errors).length) return { ok: false, errors };
	return { ok: true, data: r.output };
}

/** Whether the patrol has a leader who must be replaced is for updateRegistration to say. */
export function validateManage(raw: RawRegistration): { ok: true; data: ManageData } | { ok: false; errors: FormErrors } {
	const { members, contactIsLeader, contactName, contactPhone, contactEmail } = raw;
	const r = v.safeParse(manageSchema(contactIsLeader), { members, contactIsLeader, contactName, contactPhone, contactEmail });
	const errors = r.success ? {} : flatten(r.issues);
	if (contactIsLeader && leaderMissing(raw)) errors.leader = LEADER_MISSING;
	if (!r.success || Object.keys(errors).length) return { ok: false, errors };
	return { ok: true, data: r.output };
}

/** Which wizard step (1–3) a field error belongs to. */
export function stepOf(key: string): 1 | 2 | 3 {
	if (key === 'patrolName' || key === 'troop' || key === 'trackId') return 1;
	if (key === 'members' || key === 'leader' || key.startsWith('member_')) return 2;
	return 3;
}
