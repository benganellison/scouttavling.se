import { PATROL_STATUSES } from '@scouttavling/domain';
import { fail } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import * as v from 'valibot';
import { TRACK_GONE, isLeaderRow } from '#lib/registration/rules.ts';
import { schema, type Tx } from '#lib/server/db/index.ts';
import { inCompetition, lockPatrols, unlessArchived, type HeldCompetition } from '#lib/server/inCompetition.ts';
import { PatrolNumberTaken, TrackGone, byOrganiser, createPatrol, updatePatrol } from '#lib/server/patrols.ts';
import type { Right } from '#lib/server/right.ts';
import { patrolMissing } from './removal.server.ts';

/** Server side of the add/edit patrol form. No birth data is ever accepted. */

const trimmed = (maxLen: number) => v.pipe(v.string(), v.trim(), v.maxLength(maxLen, `Högst ${maxLen} tecken`));

const MemberSchema = v.object({
	id: v.optional(v.string()),
	firstName: trimmed(80),
	lastName: trimmed(80),
	troopText: trimmed(120),
	isLeader: v.boolean()
});

export const PatrolFormSchema = v.object({
	name: v.pipe(trimmed(80), v.minLength(1, 'Ange patrullens namn')),
	number: v.pipe(v.string(), v.trim(), v.regex(/^\d{1,5}$/, 'Ange ett nummer (1–99999)'), v.transform(Number), v.minValue(1, 'Numret måste vara minst 1')),
	trackId: v.union([v.literal(''), v.pipe(v.string(), v.uuid('Okänd klass'))]),
	troop: trimmed(120),
	contactName: trimmed(120),
	/** "Samma som patrulledare". Fine without a patrol leader: the contact has no name until one is chosen. */
	contactIsLeader: v.boolean(),
	contactPhone: v.pipe(trimmed(40), v.regex(/^[\d +()-]*$/, 'Bara siffror, mellanslag, + och -')),
	contactEmail: v.union([v.literal(''), v.pipe(trimmed(160), v.email('Ogiltig e-postadress'))]),
	contactMemberNo: v.pipe(trimmed(12), v.regex(/^\d*$/, 'Medlemsnummer är bara siffror')),
	paid: v.boolean(),
	status: v.picklist(PATROL_STATUSES, 'Okänd status'),
	members: v.pipe(v.array(MemberSchema), v.maxLength(30, 'Högst 30 medlemmar'))
});

export type PatrolFormValues = v.InferInput<typeof PatrolFormSchema>;

export function readPatrolForm(form: FormData): PatrolFormValues {
	const s = (k: string) => String(form.get(k) ?? '');
	const ids = form.getAll('memberId').map(String);
	const first = form.getAll('memberFirst').map(String);
	const last = form.getAll('memberLast').map(String);
	const troop = form.getAll('memberTroop').map(String);
	return {
		name: s('name'),
		number: s('number'),
		trackId: s('trackId'),
		troop: s('troop'),
		contactName: s('contactName'),
		contactIsLeader: form.get('contactIsLeader') === 'on',
		contactPhone: s('contactPhone'),
		contactEmail: s('contactEmail'),
		contactMemberNo: s('contactMemberNo'),
		paid: form.get('paid') === 'on',
		status: s('status') as PatrolFormValues['status'],
		members: first
			.map((f, i) => ({ ...(ids[i] ? { id: ids[i] } : {}), firstName: f, lastName: last[i] ?? '', troopText: troop[i] ?? '', isLeader: isLeaderRow(form, i) }))
			.filter((m) => m.firstName.trim() || m.lastName.trim())
	};
}

async function memberIds(tx: Tx, patrolId: string): Promise<string[]> {
	const rows = await tx.select({ id: schema.member.id }).from(schema.member).where(eq(schema.member.patrolId, patrolId));
	return rows.map((m) => m.id);
}

/** Validates and saves; returns a `fail` on errors, or the patrol number and the ids of members that this save removed (`gone`). */
export async function savePatrol(right: Right, patrolId: string | null, form: FormData, userId: string | null = null) {
	const values = readPatrolForm(form);
	const statusWas = String(form.get('statusWas') ?? '');
	const parsed = v.safeParse(PatrolFormSchema, values);
	const errors: Record<string, string> = {};
	if (!parsed.success) {
		for (const issue of parsed.issues) {
			const path = v.getDotPath(issue) ?? 'form';
			const key = path.startsWith('members') ? 'members' : path;
			errors[key] ??= issue.message;
		}
		return { error: fail(400, { values, errors }) };
	}
	const data = parsed.output;

	const { status, ...rest } = data;
	const by = byOrganiser(userId);
	const patrol = { ...rest, trackId: data.trackId || null };
	const refused = (errors: Record<string, string>, status = 400) => ({ error: fail(status, { values, errors }) });
	/** The ids of the members it removed, or null when there is no such patrol. */
	const save = async (): Promise<string[] | null> => {
		if (!patrolId) {
			await inCompetition(right, (c) => createPatrol(c, { ...patrol, status }, by), { lock: 'edit' });
			return [];
		}
		const update = async (c: HeldCompetition<'edit'>) => {
			// Locked already here, so that the members it counts as removed are those that this save removes.
			await lockPatrols(c, [patrolId]);
			const before = await memberIds(c.tx, patrolId);
			// The status is live: phones and the desk change it while this form is open, so it is only
			// mentioned when the organiser changed it here.
			const changes = { ...patrol, status: status === statusWas ? undefined : status };
			if (!(await updatePatrol(c, patrolId, changes, by))) return null;
			const after = await memberIds(c.tx, patrolId);
			return before.filter((id) => !after.includes(id));
		};
		// `edit`, since it can change the number: those who do take turns.
		return inCompetition(right, update, { lock: 'edit' });
	};
	let gone: string[];
	try {
		const saved = await unlessArchived(save, (text) => refused({ form: text }, 409));
		if (saved && 'error' in saved) return saved;
		gone = saved ?? (await patrolMissing(right.competitionId, { id: patrolId! }));
	} catch (e) {
		if (e instanceof TrackGone) return refused({ trackId: TRACK_GONE });
		if (!(e instanceof PatrolNumberTaken)) throw e;
		return refused({ number: `Nummer ${e.number} används redan` });
	}
	return { number: data.number, ...(gone.length ? { gone } : {}) };
}

/** The patrol list after a save, which offers to undo it when members were removed (`undoFor`). */
export const afterSave = (slug: string, res: { number: number; gone?: string[] }) =>
	`/admin/${slug}/patrols?saved=${res.number}${res.gone ? `&members=${res.gone.join()}` : ''}`;
