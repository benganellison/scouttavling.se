import { error } from '@sveltejs/kit';
import { requireUser } from '#lib/server/auth.ts';
import { organisationWithRepresentatives, representedBy } from '#lib/server/organisations.ts';
import { representativeAction } from '#lib/server/representativeActions.ts';

function noSuchOrganisation(): never {
	error(404, 'Organisationen finns inte, eller så företräder du den inte');
}

/** An organisation outside Scoutnet, for those who represent it. To everybody else it isn't there. */
export async function load(event) {
	const user = requireUser(event);
	const { id } = event.params;
	const represents = (await representedBy(user.id)).some((o) => o.id === id);
	const found = represents ? await organisationWithRepresentatives(id) : null;
	if (!found) noSuchOrganisation();
	return { user: { name: user.name, memberNo: user.memberNo, siteAdmin: user.siteAdmin }, ...found };
}

export const actions = {
	add: (event) => representativeAction('add', event, { kind: 'user', userId: requireUser(event).id }, noSuchOrganisation),
	remove: (event) => representativeAction('remove', event, { kind: 'user', userId: requireUser(event).id }, noSuchOrganisation)
};
