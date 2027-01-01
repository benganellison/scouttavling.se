import { and, eq } from 'drizzle-orm';
import { writeAudit, type Actor } from './audit.ts';
import { schema } from './db/index.ts';
import { inCompetition, recordChange } from './inCompetition.ts';
import type { Right } from './right.ts';

export type SetLeadResult = { ok: true; changed: boolean } | { ok: false; status: 400 | 404; message: string };

/**
 * Gives a joined station phone the role of station lead (kontrollansvarig), or removes it. For owners,
 * organisers and HQ. It counts from the next request, and the phone hears about it at its next sync.
 *
 * Locks the phone and never a patrol: a decision by the same phone (reports.ts, which locks the patrol and
 * then the phone) comes either before this or after it.
 */
export async function setLead(right: Right, deviceId: string, lead: boolean, actor: Actor): Promise<SetLeadResult> {
	return inCompetition(right, async (c) => {
		const { tx } = c;
		const [row] = await tx
			.select({ device: schema.device, inviteRevokedAt: schema.invite.revokedAt })
			.from(schema.device)
			.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
			.where(and(eq(schema.device.id, deviceId), eq(schema.device.competitionId, c.id)))
			.for('no key update', { of: schema.device })
			.limit(1);
		if (!row) return { ok: false, status: 404, message: 'Telefonen finns inte.' };
		const { device } = row;
		if (device.isLead === lead) return { ok: true, changed: false };
		if (lead) {
			if (device.role !== 'station_volunteer') return { ok: false, status: 400, message: 'Start & mål har ingen kontrollansvarig.' };
			if (device.revokedAt) return { ok: false, status: 400, message: 'Telefonen är frånkopplad.' };
			if (row.inviteRevokedAt)
				return { ok: false, status: 400, message: 'Telefonen gick med med en gammal kod. Den måste gå med igen med den nya koden först.' };
		}
		await tx.update(schema.device).set({ isLead: lead }).where(eq(schema.device.id, deviceId));
		await writeAudit(tx, actor, {
			action: lead ? 'lead.give' : 'lead.remove',
			targetType: 'competition',
			targetId: c.id,
			competitionId: c.id,
			details: { deviceId, stationId: device.stationIds[0] ?? null }
		});
		recordChange(c, 'device', deviceId);
		return { ok: true, changed: true };
	});
}
