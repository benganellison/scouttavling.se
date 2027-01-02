/** Verifying a device grant on every field request (04 §3, C3). */
import { refuseIfSuspended } from '../suspended.ts';
import { error, isHttpError } from '@sveltejs/kit';
import { and, eq, inArray, isNull, lt, or } from 'drizzle-orm';
import { LEAD_WAIT_MS } from '@scouttavling/domain';
import { calculateJwkThumbprint, compactVerify, decodeProtectedHeader, type JWK } from 'jose';
import { db, schema, type CompRow } from '#lib/server/db/index.ts';
import { GRANT_TYP, type GrantClaims } from '#lib/field/protocol.ts';
import { inCompetition, recordChange, type HeldCompetition } from '../inCompetition.ts';
import { withoutAccount } from '../right.ts';
import { signingKey, GRANT_ISSUER } from './keys.ts';

export interface DeviceContext {
	comp: CompRow;
	device: typeof schema.device.$inferSelect;
	claims: GrantClaims;
	expired: boolean;
	superseded: boolean;
	revoked: boolean;
}

function deny(code: string, message: string): never {
	error(401, { message: `${code}: ${message}` });
}
/** The server has no such phone in the competition (any more). */
export const denyUnknown = (): never => deny('grant_invalid', 'Behörigheten gäller inte den här tävlingen');

/** Verifies `Authorization: Grant <jws>` for a competition slug. Expiry is reported, not thrown (commands made in time still count). */
export async function authenticateDevice(request: Request, slug: string): Promise<DeviceContext> {
	const auth = request.headers.get('authorization') ?? '';
	const m = /^Grant\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(auth);
	if (!m) deny('grant_missing', 'Behörighet saknas');
	const jws = m[1];
	const key = await signingKey();
	let claims: GrantClaims;
	try {
		const header = decodeProtectedHeader(jws);
		if (header.typ !== GRANT_TYP || header.alg !== 'ES256' || header.kid !== key.kid) throw new Error('header');
		const { payload } = await compactVerify(jws, key.verifyKey, { algorithms: ['ES256'] });
		claims = JSON.parse(new TextDecoder().decode(payload));
	} catch {
		deny('grant_invalid', 'Ogiltig behörighet');
	}
	if (claims.iss !== GRANT_ISSUER || typeof claims.sub !== 'string') deny('grant_invalid', 'Ogiltig behörighet');
	const [row] = await db
		.select({ device: schema.device, comp: schema.competition, invite: schema.invite })
		.from(schema.device)
		.innerJoin(schema.competition, eq(schema.competition.id, schema.device.competitionId))
		.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
		.where(eq(schema.device.id, claims.sub))
		.limit(1);
	if (!row || row.comp.id !== claims.cid || row.comp.slug !== slug) denyUnknown();
	if ((await calculateJwkThumbprint(row.device.publicJwk as JWK)) !== claims.cnf?.jkt) deny('grant_invalid', 'Fel enhetsnyckel');
	// Suspended by a site admin: no snapshot, no sync. Commands stay in the device's outbox.
	refuseIfSuspended(row.comp);
	return {
		comp: row.comp,
		device: row.device,
		claims,
		expired: claims.exp * 1000 < Date.now(),
		// "Skapa ny kod" revokes the old invite: every phone that joined with it is superseded.
		superseded: !!row.invite.revokedAt || claims.gen < row.invite.generation,
		revoked: !!row.device.revokedAt
	};
}

/**
 * `inCompetition` for what somebody asks for with a phone that may not have joined yet. A phone app, also an older one,
 * must only get answers it knows: `gone` when the competition is archived or gone, and 503, as when a sync is busy,
 * when the competition can't be had in time.
 */
export async function inPhonesCompetition<T>(competitionId: string, fn: (c: HeldCompetition) => Promise<T>, gone: () => never): Promise<T> {
	let entered = false;
	try {
		return await inCompetition(withoutAccount(competitionId), (c) => {
			entered = true;
			return fn(c);
		});
	} catch (e) {
		if (entered || !isHttpError(e)) throw e;
		if (e.status === 503) error(503, 'Upptaget, försök igen strax');
		return gone();
	}
}

/**
 * The same for a phone that has joined. When its row is gone, with its station or its competition's personal data, it is
 * answered as on its next request. Otherwise the row stays until `fn` is done: what deletes it takes the lock `alone`.
 */
export const asPhone = <T>({ comp, device }: DeviceContext, fn: (c: HeldCompetition) => Promise<T>): Promise<T> =>
	inPhonesCompetition(
		comp.id,
		async (c) => {
			const [known] = await c.tx.select({ id: schema.device.id }).from(schema.device).where(eq(schema.device.id, device.id));
			return known ? fn(c) : denyUnknown();
		},
		denyUnknown
	);

/** `last_seen_at` is written at most this often per phone. */
const CONTACT_EVERY_MS = 60_000;

/**
 * Notes that the phone was in contact, for HQ's page and for whether the station has a lead. Not for a
 * phone that can no longer do anything. A lead who comes back after a silence may take over the wait
 * for a conflict, so HQ's page is told.
 */
export async function noteContact(ctx: DeviceContext, now = new Date()) {
	if (ctx.revoked || ctx.superseded || ctx.expired) return;
	const last = ctx.device.lastSeenAt;
	if (last && now.getTime() - last.getTime() < CONTACT_EVERY_MS) return;
	await asPhone(ctx, async (c) => {
		const { tx } = c;
		const [d] = await tx
			.update(schema.device)
			.set({ lastSeenAt: now })
			.where(
				and(eq(schema.device.id, ctx.device.id), or(isNull(schema.device.lastSeenAt), lt(schema.device.lastSeenAt, new Date(now.getTime() - CONTACT_EVERY_MS))))
			)
			.returning({ isLead: schema.device.isLead, stationIds: schema.device.stationIds });
		if (!d?.isLead || !d.stationIds.length || (last && now.getTime() - last.getTime() < LEAD_WAIT_MS)) return;
		const [open] = await tx
			.select({ id: schema.conflict.id })
			.from(schema.conflict)
			.where(and(inArray(schema.conflict.stationId, d.stationIds), eq(schema.conflict.status, 'open'), schema.ofPresentPatrol(schema.conflict)))
			.limit(1);
		// Without the phone's id: no phone need fetch anything.
		if (open) recordChange(c, 'device');
	});
}
