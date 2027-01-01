import { fail, type RequestEvent } from '@sveltejs/kit';
import { and, eq, inArray } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { inCompetition, unlessArchived, type HeldCompetition } from '#lib/server/inCompetition.ts';
import type { Right } from '#lib/server/right.ts';
import { decideConflict, decideParked, listConflicts, listParked, type Choice, type DecideResult } from '#lib/server/reports.ts';
import { loadStations } from '#lib/server/queries.ts';
import { formatTime } from '#lib/time.ts';
import { conflictWaitState, liveKey, nextCheck } from '#lib/live.ts';
import { UUID } from '#lib/uuid.ts';

export async function load(event) {
	const { comp } = await requireCompetition(event, event.params.slug);
	event.depends(liveKey(comp.slug));
	const now = Date.now();
	const [conflicts, parked, stations] = await Promise.all([listConflicts(comp.id, new Date(now)), listParked(comp.id), loadStations(comp.id)]);
	const patrolIds = [...new Set([...conflicts, ...parked].map((c) => c.patrolId))];
	const patrols = patrolIds.length
		? await db
				.select({ id: schema.patrol.id, number: schema.patrol.number, name: schema.patrol.name })
				.from(schema.patrol)
				.where(and(eq(schema.patrol.competitionId, comp.id), inArray(schema.patrol.id, patrolIds)))
		: [];
	const patrolOf = new Map(patrols.map((p) => [p.id, { patrol: `${p.number} ${p.name}`, patrolNumber: p.number }]));
	// Without those removed since the conflicts were read.
	const known = (c: { patrolId: string }) => patrolOf.has(c.patrolId);
	const stationName = new Map(stations.map((s) => [s.id, `${s.code} ${s.name}`]));
	const itemName = new Map(
		stations.flatMap((s) => s.items.map((i) => [i.id, s.items.length > 1 ? `${s.code} ${s.name} · ${i.name}` : `${s.code} ${s.name}`] as const))
	);
	return {
		comp: { slug: comp.slug, name: comp.name },
		/** When `wait` below changes by itself. */
		nextCheck: nextCheck(
			conflicts.map((c) => c.checkAt),
			now
		),
		conflicts: conflicts.filter(known).map(({ createdAt, patrolId, stationId, reports, waitsForLead, hqOnly, alarmAt, checkAt: _, ...c }) => ({
			...c,
			wait: conflictWaitState({ hqOnly, waitsForLead, alarmAt }, now),
			alarmTime: formatTime(alarmAt),
			...patrolOf.get(patrolId)!,
			where: stationName.get(stationId) ?? 'Okänd kontroll',
			time: formatTime(createdAt),
			reports: reports.map(({ reportedAt, ...r }) => ({ ...r, time: formatTime(reportedAt) }))
		})),
		parked: parked.filter(known).map(({ createdAt, patrolId, itemId, ...c }) => ({
			...c,
			...patrolOf.get(patrolId)!,
			where: itemName.get(itemId) ?? 'Okänd kontroll',
			time: formatTime(createdAt)
		}))
	};
}

type Event = RequestEvent<{ slug: string }>;

async function read(event: Event) {
	const { user, right } = await requireCompetition(event, event.params.slug);
	const form = await event.request.formData();
	const get = (k: string) => String(form.get(k) ?? '');
	return { right, userId: user.id, id: get('id'), seen: get('seen'), get };
}
/** Saves the decision in the competition, and answers what the page shows. */
const save = (right: Right, decision: (c: HeldCompetition) => Promise<DecideResult>) =>
	unlessArchived(
		async () => {
			const r = await inCompetition(right, decision);
			return r.ok ? { message: r.message } : fail(r.status, { message: r.message });
		},
		(message) => fail(409, { message })
	);

async function decide(event: Event, choiceOf: (get: (k: string) => string) => Choice) {
	const f = await read(event);
	if (!UUID.test(f.id)) return fail(400, { message: 'Ogiltig konflikt' });
	return save(f.right, (c) => decideConflict(c, f.id, choiceOf(f.get), f.seen, { kind: 'hq', userId: f.userId }));
}

async function park(event: Event, choice: 'use' | 'discard') {
	const f = await read(event);
	if (!UUID.test(f.id)) return fail(400, { message: 'Ogiltig rapport' });
	return save(f.right, (c) => decideParked(c, f.id, choice, f.seen, f.userId));
}

export const actions = {
	report: (event) =>
		decide(event, (get) => {
			const rest = get('rest');
			return { use: 'report', deviceId: get('deviceId'), ...(rest === 'keep' || rest === 'drop' ? { rest } : {}) };
		}),
	current: (event) => decide(event, () => ({ use: 'current' })),
	none: (event) => decide(event, () => ({ use: 'none' })),
	useParked: (event) => park(event, 'use'),
	discardParked: (event) => park(event, 'discard')
};
