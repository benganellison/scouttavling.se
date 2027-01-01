/**
 * Form actions behind the list of representatives (#lib/ui/admin/RepresentativesPanel.svelte), shared by the
 * representatives' own page and the site admin's. All checks are in organisations.ts.
 * Fields: memberNo (add), representative (remove: the row's id), reason (site admin).
 */
import { fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { enteredMemberNo } from '#lib/identityNumbers.ts';
import type { Actor } from './audit.ts';
import { formInput } from './forms.ts';
import { addRepresentative, removeRepresentative } from './organisations.ts';

function onlyAMemberNo(typed: string): string {
	const entry = enteredMemberNo(typed);
	return 'error' in entry ? '' : entry.memberNo;
}

/** `noSuchOrganisation`: for one that isn't there, and for one that the person may not change. */
export async function representativeAction(kind: 'add' | 'remove', event: RequestEvent<{ id: string }>, actor: Actor, noSuchOrganisation: () => never) {
	const form = formInput(await event.request.formData());
	const text = (k: string) => (typeof form[k] === 'string' ? form[k] : '');
	const by: Actor = actor.kind === 'site_admin' ? { ...actor, reason: text('reason') } : actor;
	const r =
		kind === 'add' ? await addRepresentative(by, event.params.id, text('memberNo')) : await removeRepresentative(by, event.params.id, text('representative'));
	if (!r) return noSuchOrganisation();
	if ('errors' in r) return fail(400, { errors: r.errors, memberNo: onlyAMemberNo(text('memberNo')) });
	const lostThePage = r.self && actor.kind === 'user';
	if (lostThePage) redirect(303, '/admin');
	return { ok: true, message: r.message };
}
