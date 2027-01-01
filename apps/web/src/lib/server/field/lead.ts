/** A station lead's decisions and corrections (POST …/lead): verified, and carried out at once or not at all. */
import { isDeepStrictEqual } from 'node:util';
import { and, eq } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.ts';
import type { HeldCompetition } from '#lib/server/inCompetition.ts';
import { correctScore, decideConflict, NOT_LEAD, type Decider } from '#lib/server/reports.ts';
import type { LeadAnswer, LeadRequest } from '#lib/field/protocol.ts';
import { CommandVerifyError, verifyLeadJws } from '#lib/field/verify.ts';
import { asPhone, noteContact, type DeviceContext } from './device.ts';

type Refused = Extract<LeadAnswer, { ok: false }>;

/** Rolls the request back, so that a refused one leaves nothing and may be sent again. */
class Refusal extends Error {
	constructor(readonly answer: Refused) {
		super(answer.message);
	}
}
const refused = (code: Refused['code'], message: string): Refused => ({ ok: false, code, message });

async function carryOut(c: HeldCompetition, ctx: DeviceContext, body: LeadRequest): Promise<LeadAnswer> {
	const by: Decider = { kind: 'lead', deviceId: ctx.device.id, stationIds: ctx.claims.stations, commandId: body.requestId };
	if (body.type === 'Decide') {
		const r = await decideConflict(c, body.conflictId, body.choice, body.seen, by);
		return r.ok ? r : refused(r.code, r.message);
	}
	const { patrolId, itemId, baseVersion, seen } = body;
	const raw = body.type === 'Correct' ? { value: body.value, style: body.style } : null;
	const r = await correctScore(c, { patrolId, itemId, raw, baseVersion, seen, by });
	switch (r.result) {
		case 'rejected':
			return refused(r.code, r.reason);
		case 'stale':
			return refused(
				'changed',
				r.conflict === 'over'
					? 'Konflikten om patrullen har ändrats eller är redan avgjord. Titta igen innan du rättar.'
					: r.conflict
						? 'Rapporterna om patrullen skiljer sig åt, och något har ändrats sedan du började. Titta på konflikten innan du rättar.'
						: 'Poängen har ändrats. Titta igen innan du rättar.'
			);
		case 'duplicate':
			return { ok: true, message: raw ? 'Samma poäng gäller redan.' : 'Det finns redan ingen poäng.' };
		default:
			return { ok: true, message: raw ? 'Poängen är rättad.' : 'Poängen är borttagen.' };
	}
}

/** The same request, whatever the phone's clock said. */
function sameRequest(stored: unknown, body: LeadRequest): boolean {
	const { clientNow: _, ...was } = stored as LeadRequest;
	const { clientNow: __, ...is } = body;
	return isDeepStrictEqual(was, is);
}

/** Phones with a request under way. In memory: there is one instance (ADR-0002). */
const underWay = new Set<string>();

/**
 * One request at a time per phone, so that no phone can use up the database connections. Null: the last
 * one is not done, and the same request may be sent again. The caller has refused phones that are
 * disconnected or whose grant has expired.
 */
export async function leadRequest(ctx: DeviceContext, jws: string): Promise<LeadAnswer | null> {
	const { id } = ctx.device;
	if (underWay.has(id)) return null;
	underWay.add(id);
	try {
		return await answerRequest(ctx, jws);
	} finally {
		underWay.delete(id);
	}
}

async function answerRequest(ctx: DeviceContext, jws: string): Promise<LeadAnswer> {
	const { comp, device } = ctx;
	let body: LeadRequest;
	try {
		body = await verifyLeadJws(jws, device.publicJwk, device.id);
	} catch (e) {
		if (e instanceof CommandVerifyError) return refused('invalid', e.message);
		throw e;
	}
	if (body.competitionId !== comp.id) return refused('invalid', 'Begäran gäller en annan tävling.');
	await noteContact(ctx);
	// Checked again with the write. Here it keeps everybody else from holding a connection and the patrol.
	// A former lead whose answer was lost still hears that the decision was carried out.
	if (!device.isLead || device.role !== 'station_volunteer') {
		const [done] = await db
			.select({ id: schema.command.id })
			.from(schema.command)
			.where(and(eq(schema.command.id, body.requestId), eq(schema.command.deviceId, device.id)))
			.limit(1);
		if (!done) return refused('not_lead', NOT_LEAD);
	}
	try {
		return await asPhone(ctx, async (c) => {
			const { tx } = c;
			// Reserves the id. A copy sent at the same time waits here until this one is done, then reads its answer.
			const [fresh] = await tx
				.insert(schema.command)
				.values({
					id: body.requestId,
					competitionId: comp.id,
					deviceId: device.id,
					type: body.type,
					payload: body,
					clientAt: new Date(body.clientNow),
					result: 'accepted'
				})
				.onConflictDoNothing({ target: schema.command.id })
				.returning({ id: schema.command.id });
			if (!fresh) {
				const [old] = await tx.select().from(schema.command).where(eq(schema.command.id, body.requestId)).limit(1);
				const message = (old.resultDetail as { message?: unknown } | null)?.message;
				if (old.competitionId !== comp.id || old.deviceId !== device.id || !sameRequest(old.payload, body) || typeof message !== 'string')
					throw new Refusal(refused('invalid', 'Begäran finns redan.'));
				return { ok: true as const, message };
			}
			const answer = await carryOut(c, ctx, body);
			if (!answer.ok) throw new Refusal(answer);
			await tx
				.update(schema.command)
				.set({ resultDetail: { message: answer.message } })
				.where(eq(schema.command.id, body.requestId));
			return answer;
		});
	} catch (e) {
		if (e instanceof Refusal) return e.answer;
		throw e;
	}
}
