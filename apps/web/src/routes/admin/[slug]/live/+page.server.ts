import { fail } from '@sveltejs/kit';
import { eq } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { schema } from '#lib/server/db/index.ts';
import { inCompetition, recordChange } from '#lib/server/inCompetition.ts';
import { acknowledgeAlarm } from '#lib/server/alarmAcks.ts';
import { loadDashboard } from '#lib/server/dashboard.ts';
import { liveKey, nextCheck } from '#lib/live.ts';

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	event.depends(liveKey(comp.slug));
	const now = Date.now();
	const { nextCheckAt, ...dash } = await loadDashboard(comp, now);
	return {
		comp: { slug: comp.slug, name: comp.name, backupMode: comp.backupMode, status: comp.status, multiDay: comp.multiDay },
		...dash,
		nextCheck: nextCheck([nextCheckAt], now)
	};
}

export const actions = {
	/** "Starta reservläge" / "Avsluta reservläge": broadcast to every device via the change feed. */
	backup: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug);
		const on = (await event.request.formData()).get('on') === '1';
		await inCompetition(
			comp.id,
			async (c) => {
				await c.tx.update(schema.competition).set({ backupMode: on }).where(eq(schema.competition.id, c.id));
				recordChange(c, 'competition', c.id);
			},
			{ lock: 'edit' }
		);
		return { backup: on };
	},
	ack: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug);
		const key = String((await event.request.formData()).get('key') ?? '');
		if (!key) return fail(400, { message: 'Saknar larm' });
		acknowledgeAlarm(comp.id, key);
		return { acked: key };
	}
};
