/**
 * Form actions behind the list of representatives (#lib/ui/admin/RepresentativesPanel.svelte), shared by the
 * representatives' own page and the site admin's. All checks are in organisations.ts.
 * Fields: memberNo (add), representative (remove: the row's id), reason (site admin).
 */
import { error, fail, redirect, type RequestEvent } from '@sveltejs/kit';
import { looksLikePersonnummer } from '#lib/identityNumbers.ts';
import type { Actor } from './audit.ts';
import { formInput } from './forms.ts';
import { addRepresentative, removeRepresentative } from './organisations.ts';

/** The same for an organisation that isn't there and for one that somebody doesn't represent. */
export function noSuchOrganisation(): never {
	error(404, 'Organisationen finns inte, eller så företräder du den inte');
}

const withoutPersonnummer = (typed: string) => (looksLikePersonnummer(typed) ? '' : typed);

export async function representativeAction(kind: 'add' | 'remove', event: RequestEvent<{ id: string }>, actor: Actor) {
	const form = formInput(await event.request.formData());
	const text = (k: string) => (typeof form[k] === 'string' ? form[k] : '');
	const by: Actor = actor.kind === 'site_admin' ? { ...actor, reason: text('reason') } : actor;
	const r =
		kind === 'add' ? await addRepresentative(by, event.params.id, text('memberNo')) : await removeRepresentative(by, event.params.id, text('representative'));
	if (!r) noSuchOrganisation();
	if ('errors' in r) {
		const memberNo = withoutPersonnummer(text('memberNo'));
		return fail(400, { errors: r.errors, memberNo });
	}
	const lostThePage = r.self && actor.kind === 'user';
	if (lostThePage) redirect(303, '/admin');
	return { ok: true, message: r.message };
}
