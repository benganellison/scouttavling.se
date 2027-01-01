import { fail, redirect } from '@sveltejs/kit';
import { looksLikePersonnummer } from '#lib/identityNumbers.ts';
import { formInput } from '#lib/server/forms.ts';
import { addOrganisation, listOrganisations } from '#lib/server/organisations.ts';
import { requireSiteAdmin } from '#lib/server/siteAdmin.ts';

export async function load(event) {
	requireSiteAdmin(event);
	return { organisations: await listOrganisations() };
}

export const actions = {
	add: async (event) => {
		const admin = requireSiteAdmin(event);
		const form = formInput(await event.request.formData());
		const r = await addOrganisation(admin, form);
		if ('id' in r) redirect(303, `/site-admin/o/${r.id}`);
		// What was typed comes back, except somebody's personnummer.
		const kept = (k: string) => (typeof form[k] === 'string' && !looksLikePersonnummer(form[k]) ? form[k] : '');
		return fail(400, { errors: r.errors, values: { name: kept('name'), orgNo: kept('orgNo'), memberNo: kept('memberNo'), reason: kept('reason') } });
	}
};
