import { requireCompetition } from '#lib/server/auth.ts';
import { writeAudit, type Actor } from '#lib/server/audit.ts';
import { inCompetition } from '#lib/server/inCompetition.ts';
import { personalDataExport } from '#lib/server/personalDataExport.ts';

/**
 * Every personal datum this edition holds, as JSON (GDPR access requests, or before "Ta bort
 * personuppgifter"). Owners only, also in an archived or suspended competition. Each export is written to the audit
 * log (ids only), together with the check of who asks.
 */
export async function GET(event) {
	const { comp, user, access, right } = await requireCompetition(event, event.params.slug, ['owner']);
	const actor: Actor = access ? { kind: 'site_admin', userId: user.id, reason: access.reason } : { kind: 'user', userId: user.id };
	const body = await inCompetition(
		right,
		async (c) => {
			const file = await personalDataExport(c);
			await writeAudit(c.tx, actor, {
				action: 'competition.export_personal_data',
				targetType: 'competition',
				targetId: c.id,
				competitionId: c.id,
				seriesId: c.comp.seriesId,
				details: { patrols: file.patrols.length }
			});
			return file;
		},
		{ lock: 'alone', archived: 'allow', suspended: 'allow' }
	);
	return new Response(JSON.stringify(body, null, 2), {
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'content-disposition': `attachment; filename="personuppgifter-${comp.slug}.json"`,
			'cache-control': 'private, no-store'
		}
	});
}
