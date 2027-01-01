import { error } from '@sveltejs/kit';
import { listAudit } from '#lib/server/audit.ts';
import { organisationWithRepresentatives } from '#lib/server/organisations.ts';
import { requireSiteAdmin } from '#lib/server/siteAdmin.ts';

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function load(event) {
	requireSiteAdmin(event);
	const { id } = event.params;
	// Checked first: PostgreSQL's error for something else repeats it, and that is logged.
	const found = UUID.test(id) ? await organisationWithRepresentatives(id) : null;
	if (!found) error(404, 'Organisationen finns inte');
	return { ...found, audit: await listAudit({ organisationId: id }) };
}
