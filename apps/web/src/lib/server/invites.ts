import { and, desc, eq, isNull } from 'drizzle-orm';
import { db, schema, type Queryable } from './db/index.ts';
import { inCompetition, recordChange, type HeldCompetition } from './inCompetition.ts';
import type { Right } from './right.ts';
import { stationsOf } from './queries.ts';
import { randomToken, sha256 } from './auth.ts';
import { publicOrigin } from './origin.ts';
import { qrSvg } from './qr.ts';
import { seal, unseal } from './sealed.ts';

/**
 * Invite secrets (contract: /j/<secret>, 128-bit base64url, sha256 stored).
 *
 * The field agent only ever needs the hash. Organisers, however, must be able
 * to re-display the QR (invite panel, printed code sheets) long after the
 * invite was created, so the secret is additionally stored encrypted in
 * `invite.secret_enc`: AES-256-GCM, random 96-bit IV, key from a server secret
 * that is not in the database (#lib/server/sealed.ts). A database dump alone
 * does not reveal working links; rotating a code revokes the old row and
 * disconnects its phones, so a leaked secret is cut off with one click.
 */
const KEY_CONTEXT = 'scouttavling.invite-secret.v1'; // gitleaks:allow (a public key-derivation label, not a secret)

export const encryptSecret = (patrolCodeKey: string, secret: string) => seal(patrolCodeKey, KEY_CONTEXT, secret);
export const decryptSecret = (patrolCodeKey: string, enc: string | null) => unseal(patrolCodeKey, KEY_CONTEXT, enc);

export { publicOrigin } from './origin.ts';

export function inviteUrl(origin: string, secret: string): string {
	return `${origin}/j/${secret}`;
}

export { qrSvg } from './qr.ts';

export type InviteRow = typeof schema.invite.$inferSelect;

/**
 * Creates a new invite (generation = previous + 1) and revokes any active one for the same target.
 * `lead`: the station's second invite, for station leads; replacing one leaves the other as it is.
 */
export async function rotateInvite(c: HeldCompetition<'edit'>, stationId: string | null, { lead = false }: { lead?: boolean } = {}) {
	const { tx, comp } = c;
	if (lead && !stationId) throw new Error('The start & finish desk has no leads');
	const target = stationId
		? and(eq(schema.invite.stationId, stationId), eq(schema.invite.lead, lead))
		: and(isNull(schema.invite.stationId), eq(schema.invite.role, 'startfinish'));
	const [prev] = await tx
		.select()
		.from(schema.invite)
		.where(and(eq(schema.invite.competitionId, comp.id), target))
		.orderBy(desc(schema.invite.generation))
		.limit(1);
	await tx
		.update(schema.invite)
		.set({ revokedAt: new Date() })
		.where(and(eq(schema.invite.competitionId, comp.id), target, isNull(schema.invite.revokedAt)));
	// Its phones are out, and leads among them no leads any more: a conflict may alarm HQ now.
	if (stationId && prev) recordChange(c, 'device');
	const secret = randomToken(16);
	const [row] = await tx
		.insert(schema.invite)
		.values({
			competitionId: comp.id,
			stationId,
			role: stationId ? 'station_volunteer' : 'startfinish',
			lead,
			secretHash: await sha256(secret),
			secretEnc: await encryptSecret(comp.patrolCodeKey, secret),
			generation: (prev?.generation ?? 0) + 1
		})
		.returning();
	return { invite: row, secret };
}

/**
 * Active (non-revoked, newest) invite per station id; key '' = start & finish. The leads' invites only
 * with `lead`, and then nothing else, so that they are never shown or printed by mistake.
 */
export async function activeInvites(competitionId: string, { lead = false }: { lead?: boolean } = {}, q: Queryable = db): Promise<Map<string, InviteRow>> {
	const rows = await q
		.select()
		.from(schema.invite)
		.where(and(eq(schema.invite.competitionId, competitionId), eq(schema.invite.lead, lead), isNull(schema.invite.revokedAt)))
		.orderBy(desc(schema.invite.generation));
	const out = new Map<string, InviteRow>();
	for (const r of rows) {
		const k = r.stationId ?? '';
		if (!out.has(k)) out.set(k, r);
	}
	return out;
}

/**
 * The printed code sheets: the volunteers' codes, or with `lead` the station leads'. `?s=` in the address:
 * only that station's. `missing`: stations without a code, or whose code can no longer be shown.
 */
export async function codeSheets(
	comp: { id: string; patrolCodeKey: string },
	stations: { id: string; code: string; name: string }[],
	url: URL,
	{ lead = false }: { lead?: boolean } = {}
) {
	const invites = await activeInvites(comp.id, { lead });
	const only = url.searchParams.get('s');
	const wanted = only ? stations.filter((s) => s.id === only) : stations;
	const sheets: { id: string; code: string; name: string; qr: string }[] = [];
	for (const s of wanted) {
		const inv = invites.get(s.id);
		const secret = inv && (await decryptSecret(comp.patrolCodeKey, inv.secretEnc));
		if (secret) sheets.push({ id: s.id, code: s.code, name: s.name, qr: await qrSvg(inviteUrl(publicOrigin(url), secret), { margin: 0 }) });
	}
	return { sheets, missing: only ? 0 : wanted.length - sheets.length };
}

/** Creates codes (`lead`: the leads') for the stations that have none, or whose code can no longer be shown. */
export async function createMissingInvites(right: Right, { lead }: { lead: boolean }) {
	await inCompetition(
		right,
		async (c) => {
			const invites = await activeInvites(c.id, { lead }, c.tx);
			for (const { id } of await stationsOf(c.id, c.tx)) {
				const inv = invites.get(id);
				if (inv && (await decryptSecret(c.comp.patrolCodeKey, inv.secretEnc))) continue;
				await rotateInvite(c, id, { lead });
			}
		},
		{ lock: 'edit' }
	);
}
