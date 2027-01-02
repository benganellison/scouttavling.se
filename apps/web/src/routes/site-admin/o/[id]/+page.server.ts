import { error, fail, type RequestEvent } from '@sveltejs/kit';
import { listAudit } from '#lib/server/audit.ts';
import { db } from '#lib/server/db/index.ts';
import { formInput } from '#lib/server/forms.ts';
import {
	correctOrgNo,
	organisationWithRepresentatives,
	renameOrganisation,
	stopOrOpenOrganisation,
	type OrganisationChangeKind
} from '#lib/server/organisations.ts';
import { ownedByOrganisation } from '#lib/server/owningOrganisation.ts';
import { representativeAction } from '#lib/server/representativeActions.ts';
import { requireSiteAdmin } from '#lib/server/siteAdmin.ts';

function noSuchOrganisation(): never {
	error(404, 'Organisationen finns inte');
}

export async function load(event) {
	requireSiteAdmin(event);
	const { id } = event.params;
	const found = await organisationWithRepresentatives(id);
	if (!found) noSuchOrganisation();
	const [owned, audit] = await Promise.all([ownedByOrganisation(db, id), listAudit({ organisationId: id })]);
	return { ...found, owned, audit };
}

async function change(section: OrganisationChangeKind, save: typeof renameOrganisation, event: RequestEvent<{ id: string }>) {
	const admin = requireSiteAdmin(event);
	const form = formInput(await event.request.formData());
	const r = await save(admin, event.params.id, form);
	if (!r) noSuchOrganisation();
	if ('message' in r) return { section, ok: true, message: r.message };
	return fail(400, { section, errors: r.errors });
}

export const actions = {
	rename: (event) => change('rename', renameOrganisation, event),
	orgNo: (event) => change('orgNo', correctOrgNo, event),
	stop: (event) => change('stop', (...to) => stopOrOpenOrganisation('stopped', ...to), event),
	open: (event) => change('open', (...to) => stopOrOpenOrganisation('open', ...to), event),
	add: (event) => representativeAction('add', event, { kind: 'site_admin', userId: requireSiteAdmin(event).id }, noSuchOrganisation),
	remove: (event) => representativeAction('remove', event, { kind: 'site_admin', userId: requireSiteAdmin(event).id }, noSuchOrganisation)
};
