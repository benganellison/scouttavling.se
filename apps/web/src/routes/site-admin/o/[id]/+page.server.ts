import { error } from '@sveltejs/kit';
import { listAudit } from '#lib/server/audit.ts';
import { organisationWithRepresentatives } from '#lib/server/organisations.ts';
import { requireSiteAdmin } from '#lib/server/siteAdmin.ts';
import { UUID } from '#lib/uuid.ts';

export async function load(event) {
	requireSiteAdmin(event);
	const { id } = event.params;
	// Checked first, since an error from PostgreSQL would be logged with what was sent.
	const found = UUID.test(id) ? await organisationWithRepresentatives(id) : null;
	if (!found) error(404, 'Organisationen finns inte');
	return { ...found, audit: await listAudit({ organisationId: id }) };
}
