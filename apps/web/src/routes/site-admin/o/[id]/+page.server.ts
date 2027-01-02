import { error } from '@sveltejs/kit';
import { listAudit } from '#lib/server/audit.ts';
import { db } from '#lib/server/db/index.ts';
import { organisationWithRepresentatives } from '#lib/server/organisations.ts';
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

export const actions = {
	add: (event) => representativeAction('add', event, { kind: 'site_admin', userId: requireSiteAdmin(event).id }, noSuchOrganisation),
	remove: (event) => representativeAction('remove', event, { kind: 'site_admin', userId: requireSiteAdmin(event).id }, noSuchOrganisation)
};
