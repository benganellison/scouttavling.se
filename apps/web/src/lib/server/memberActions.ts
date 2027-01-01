import { fail } from '@sveltejs/kit';
import {
	OwnershipError,
	changeMembers,
	memberNosIn,
	replaceOwnership,
	transferOwnership,
	userByMemberNo,
	type ManagedRole,
	type OwnershipActor,
	type Scope
} from './ownership.ts';
import type { SessionUser } from './auth.ts';
import { db } from './db/index.ts';
import { unlessArchived } from './inCompetition.ts';
import { keptReason } from './keptReason.ts';
import { adminActor } from './siteAdmin.ts';

/**
 * Form actions behind the "Ägare och arrangörer" panel (#lib/ui/admin/MembersPanel.svelte), shared by
 * an edition's settings, the series page and /site-admin. All checks live in ownership.ts.
 * Fields: memberNo + role (add), userId + role (role), userId (remove, transfer), reason (site admin).
 */

export type MemberAction = 'add' | 'role' | 'remove' | 'leave' | 'transfer';

const role = (v: FormDataEntryValue | null): ManagedRole | null => (v === 'owner' || v === 'organiser' ? v : null);

export const memberAction = (kind: MemberAction, f: FormData, scope: Scope, actor: OwnershipActor, names: Map<string, string> = new Map()) =>
	unlessArchived(
		() => act(kind, f, scope, actor, names),
		(text) => fail(409, { section: 'members', errors: { members: text } as Record<string, string>, memberNo: typedMemberNo(f) })
	);

export async function memberActionOnBehalf(kind: MemberAction, f: FormData, scope: Scope, admin: SessionUser, names: Map<string, string>) {
	const kept = await reasonIn(f, scope);
	if ('error' in kept) return refusedReason(f, kept.error);
	return memberAction(kind, f, scope, adminActor(admin, kept.reason), names);
}

const typedMemberNo = (f: FormData) => String(f.get('memberNo') ?? '');

async function reasonIn(f: FormData, scope: Scope) {
	return keptReason(f.get('reason'), { memberNos: [typedMemberNo(f), ...(await memberNosIn(db, scope))] });
}

const refusedReason = (f: FormData, reason: string) =>
	fail(400, { section: 'members', errors: { reason } as Record<string, string>, memberNo: typedMemberNo(f) });

async function act(kind: MemberAction, f: FormData, scope: Scope, actor: OwnershipActor, names: Map<string, string>) {
	const userId = String(f.get('userId') ?? '');
	const memberNo = typedMemberNo(f);
	try {
		switch (kind) {
			case 'add': {
				const r = role(f.get('role')) ?? 'organiser';
				const found = await userByMemberNo(memberNo);
				if ('error' in found) return fail(400, { section: 'members', errors: { memberNo: found.error } as Record<string, string>, memberNo });
				const u = found.user;
				await changeMembers(scope, actor, [{ op: 'set', userId: u.id, role: r }]);
				return { section: 'members', ok: true, message: `${u.name} är nu ${r === 'owner' ? 'ägare' : 'arrangör'}.`, added: u.name };
			}
			case 'role': {
				const r = role(f.get('role'));
				if (!r || !userId) return fail(400, { section: 'members', errors: { members: 'Välj en roll.' } as Record<string, string> });
				await changeMembers(scope, actor, [{ op: 'set', userId, role: r }]);
				return { section: 'members', ok: true, message: `${names.get(userId) ?? 'Personen'} är nu ${r === 'owner' ? 'ägare' : 'arrangör'}.` };
			}
			case 'remove': {
				if (!userId) return fail(400, { section: 'members', errors: { members: 'Välj en person.' } as Record<string, string> });
				await changeMembers(scope, actor, [{ op: 'remove', userId }]);
				return { section: 'members', ok: true, message: `${names.get(userId) ?? 'Personen'} är borttagen.` };
			}
			case 'leave': {
				if (!actor.userId) return fail(400, { section: 'members', errors: { members: 'Ingen användare.' } as Record<string, string> });
				await changeMembers(scope, actor, [{ op: 'remove', userId: actor.userId }]);
				return { section: 'members', ok: true, left: true, message: 'Du har lämnat.' };
			}
			case 'transfer': {
				await transferOwnership(scope, actor, userId);
				return { section: 'members', ok: true, message: `${names.get(userId) ?? 'Personen'} är nu ägare, och du är arrangör.` };
			}
		}
	} catch (e) {
		if (e instanceof OwnershipError)
			return fail(e.code === 'forbidden' ? 403 : 400, { section: 'members', errors: { members: e.message } as Record<string, string>, memberNo });
		throw e;
	}
}

/**
 * "Ersätt ägare" for a site admin: add `memberNo` as owner and remove the old owner in ONE
 * transaction, so a competition whose only owner is gone never has zero owners.
 */
export async function replaceOwner(f: FormData, scope: Scope, admin: SessionUser) {
	const memberNo = typedMemberNo(f);
	const oldUserId = String(f.get('userId') ?? '');
	const kept = await reasonIn(f, scope);
	if ('error' in kept) return refusedReason(f, kept.error);
	const found = await userByMemberNo(memberNo);
	if ('error' in found) return fail(400, { section: 'members', errors: { replace: found.error } as Record<string, string>, memberNo });
	if (found.user.id === oldUserId)
		return fail(400, { section: 'members', errors: { replace: 'Välj en annan person än den nuvarande ägaren.' } as Record<string, string>, memberNo });
	try {
		await replaceOwnership(scope, adminActor(admin, kept.reason), oldUserId, found.user.id);
	} catch (err) {
		if (err instanceof OwnershipError) return fail(400, { section: 'members', errors: { replace: err.message } as Record<string, string>, memberNo });
		throw err;
	}
	return { section: 'members', ok: true, message: `${found.user.name} är nu ägare.` };
}
