import { requireCompetition } from '#lib/server/auth.ts';
import { db } from '#lib/server/db/index.ts';
import { writeAudit } from '#lib/server/audit.ts';
import { personalDataExport } from '#lib/server/personalDataExport.ts';

/**
 * Every personal datum this edition holds, as JSON (GDPR access requests, or before "Ta bort
 * personuppgifter"). Owners only; each export is written to the audit log (ids only).
 */
export async function GET(event) {
	const { comp, user, access } = await requireCompetition(event, event.params.slug, ['owner']);
	const body = await personalDataExport(comp.id);
	await writeAudit(db, access ? { kind: 'site_admin', userId: user.id, reason: access.reason } : { kind: 'user', userId: user.id }, {
		action: 'competition.export_personal_data',
		targetType: 'competition',
		targetId: comp.id,
		competitionId: comp.id,
		seriesId: comp.seriesId,
		details: { patrols: body.patrols.length }
	});
	return new Response(JSON.stringify(body, null, 2), {
		headers: {
			'content-type': 'application/json; charset=utf-8',
			'content-disposition': `attachment; filename="personuppgifter-${comp.slug}.json"`,
			'cache-control': 'private, no-store'
		}
	});
}
