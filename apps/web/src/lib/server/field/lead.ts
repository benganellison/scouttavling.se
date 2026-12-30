/** A station lead's decisions and corrections (POST …/lead): verified, and carried out at once or not at all. */
import { eq } from 'drizzle-orm';
import { db, schema, type Tx } from '#lib/server/db/index.ts';
import { correctScore, decideConflict, type Decider } from '#lib/server/reports.ts';
import type { LeadAnswer, LeadRequest } from '#lib/field/protocol.ts';
import { CommandVerifyError, verifyLeadJws } from '#lib/field/verify.ts';
import { noteContact, type DeviceContext } from './device.ts';

type Refused = Extract<LeadAnswer, { ok: false }>;

/** Rolls the request back, so that a refused one leaves nothing and may be sent again. */
class Refusal extends Error {
	constructor(readonly answer: Refused) {
		super(answer.message);
	}
}
const refused = (code: Refused['code'], message: string): Refused => ({ ok: false, code, message });

async function carryOut(tx: Tx, ctx: DeviceContext, body: LeadRequest): Promise<LeadAnswer> {
	const by: Decider = { kind: 'lead', deviceId: ctx.device.id, stationIds: ctx.claims.stations, commandId: body.requestId };
	if (body.type === 'Decide') {
		const r = await decideConflict(ctx.comp.id, body.conflictId, body.choice, body.seen, by, tx);
		return r.ok ? r : refused(r.code, r.message);
	}
	const { patrolId, itemId, baseVersion } = body;
	const raw = body.type === 'Correct' ? { value: body.value, style: body.style } : null;
	const r = await correctScore({ competitionId: ctx.comp.id, patrolId, itemId, raw, baseVersion, by }, tx);
	switch (r.result) {
		case 'rejected':
			return refused(r.code, r.reason);
		case 'stale':
			return refused('changed', 'Poängen har ändrats. Titta igen innan du rättar.');
		case 'duplicate':
			return { ok: true, message: raw ? 'Samma poäng gäller redan.' : 'Det finns redan ingen poäng.' };
		default:
			return { ok: true, message: raw ? 'Poängen är rättad.' : 'Poängen är borttagen.' };
	}
}

/** The caller has refused phones that are disconnected or whose grant has expired. */
export async function leadRequest(ctx: DeviceContext, jws: string): Promise<LeadAnswer> {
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
	try {
		return await db.transaction(async (tx) => {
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
				if (old.competitionId !== comp.id || old.deviceId !== device.id || old.type !== body.type || typeof message !== 'string')
					throw new Refusal(refused('invalid', 'Begäran finns redan.'));
				return { ok: true as const, message };
			}
			const answer = await carryOut(tx, ctx, body);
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
