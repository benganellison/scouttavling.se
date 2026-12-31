/**
 * Server-side command verification and batch processing (04 §3.3), written
 * against injected dependencies so it can be unit-tested without a database.
 * The DB-backed implementation lives in #lib/server/field.ts.
 */
import { compactVerify, decodeProtectedHeader, importJWK, type JWK } from 'jose';
import {
	CMD_TYP,
	LEAD_TYP,
	MAX_BATCH,
	parseCommandBody,
	parseLeadRequest,
	peekJws,
	type CommandBody,
	type CommandResult,
	type LeadRequest
} from './protocol.ts';

export class CommandVerifyError extends Error {}

/** Verifies a JWS of one kind (`typ`) against the device's registered public key, and reads its content. */
async function verifySigned<T extends { deviceId: string }>(
	jws: string,
	typ: string,
	parse: (json: unknown) => { ok: true; body: T } | { ok: false; reason: string },
	publicJwk: JsonWebKey,
	expectedDeviceId: string
): Promise<T> {
	let header;
	try {
		header = decodeProtectedHeader(jws);
	} catch {
		throw new CommandVerifyError('Trasig signatur');
	}
	if (header.alg !== 'ES256' || header.typ !== typ) throw new CommandVerifyError('Fel signaturtyp');
	let payload: Uint8Array;
	try {
		const key = await importJWK({ kty: 'EC', crv: 'P-256', x: publicJwk.x, y: publicJwk.y } as JWK, 'ES256');
		({ payload } = await compactVerify(jws, key, { algorithms: ['ES256'] }));
	} catch {
		throw new CommandVerifyError('Ogiltig signatur');
	}
	let json: unknown;
	try {
		json = JSON.parse(new TextDecoder().decode(payload));
	} catch {
		throw new CommandVerifyError('Ogiltigt innehåll');
	}
	const parsed = parse(json);
	if (!parsed.ok) throw new CommandVerifyError(parsed.reason);
	if (parsed.body.deviceId !== expectedDeviceId) throw new CommandVerifyError('Kommandot tillhör en annan enhet');
	return parsed.body;
}

export const verifyCommandJws = (jws: string, publicJwk: JsonWebKey, expectedDeviceId: string): Promise<CommandBody> =>
	verifySigned(jws, CMD_TYP, parseCommandBody, publicJwk, expectedDeviceId);

/** A station lead's decision or correction. Throws CommandVerifyError. */
export const verifyLeadJws = (jws: string, publicJwk: JsonWebKey, expectedDeviceId: string): Promise<LeadRequest> =>
	verifySigned(jws, LEAD_TYP, parseLeadRequest, publicJwk, expectedDeviceId);

export interface BatchContext {
	deviceId: string;
	publicJwk: JsonWebKey;
	role: 'station_volunteer' | 'startfinish';
	/** Stations in the grant (intersected with the device row). */
	stations: string[];
	revoked: boolean;
	/** The device's invite was replaced ("Skapa ny kod") after it joined. */
	superseded: boolean;
	/** Grant expiry, unix seconds. */
	grantExp: number;
	/** Grant issue time, unix seconds (no command can be older than the device's join). */
	grantIat: number;
	lastSeq: number;
	/**
	 * The competition is closed: results are locked for volunteers, but a late report (a phone that
	 * was offline at the prize ceremony) is kept for HQ instead of being dropped (C4).
	 */
	closed?: boolean;
	now?: Date;
}

export interface BatchDeps {
	/** Atomically reserves the command id. Returns the stored result if it was seen before. */
	claim(body: CommandBody): Promise<{ fresh: true } | { fresh: false; result: CommandResult }>;
	/** Stores the final result for a claimed command. */
	finish(body: CommandBody, result: CommandResult, detail?: Record<string, unknown>): Promise<void>;
	/** Scope facts: the station owning the item (score commands) and whether the patrol belongs to the competition. */
	lookup(body: CommandBody): Promise<{ stationId: string | null; patrolOk: boolean }>;
	/** Applies an authorised command that passed every check (writeScore / voidScore / status). Never quarantines. */
	apply(body: CommandBody): Promise<CommandResult>;
	/**
	 * Runs one command's claim → checks → apply/quarantine → finish as one unit (a DB transaction):
	 * if anything fails, nothing is kept, so the phone's retry is processed afresh instead of being
	 * answered "already being processed". Optional (unit tests run without it).
	 */
	atomic?<T>(fn: () => Promise<T>): Promise<T>;
	/** Stores a quarantined command for HQ review (never dropped, C4). false = this device's quarantine is full. */
	quarantine(body: CommandBody, reason: string): Promise<boolean>;
}

const MAX_AHEAD_MS = 10 * 60_000;
/** Phones join a few minutes before use; a command dated well before the join was not made then. */
const MAX_BEFORE_JOIN_MS = 10 * 60_000;

export async function processBatch(jwsList: string[], ctx: BatchContext, deps: BatchDeps): Promise<{ results: CommandResult[]; lastSeq: number }> {
	if (jwsList.length > MAX_BATCH) throw new CommandVerifyError(`Högst ${MAX_BATCH} kommandon per anrop`);
	const now = ctx.now ?? new Date();
	// Order by deviceSeq (unverified peek only for sorting; each is verified below).
	const ordered = jwsList
		.map((jws, i) => {
			let seq = Number.MAX_SAFE_INTEGER;
			let id = `index-${i}`;
			try {
				const p = peekJws<{ deviceSeq?: number; commandId?: string }>(jws);
				if (typeof p.deviceSeq === 'number') seq = p.deviceSeq;
				if (typeof p.commandId === 'string') id = p.commandId;
			} catch {
				/* rejected below */
			}
			return { jws, seq, id, i };
		})
		.sort((a, b) => a.seq - b.seq || a.i - b.i);

	const results: CommandResult[] = [];
	let lastSeq = ctx.lastSeq;
	for (const { jws, id } of ordered) {
		let body: CommandBody;
		try {
			body = await verifyCommandJws(jws, ctx.publicJwk, ctx.deviceId);
		} catch (e) {
			results.push({ commandId: id, result: 'rejected', reason: e instanceof Error ? e.message : 'Ogiltigt kommando' });
			continue;
		}
		const atomic = deps.atomic ?? (<T>(fn: () => Promise<T>) => fn());
		const result = await atomic(() => processOne(body, ctx, deps, now, lastSeq));
		results.push(result);
		if (body.deviceSeq > lastSeq) lastSeq = body.deviceSeq;
	}
	return { results, lastSeq };
}

async function processOne(body: CommandBody, ctx: BatchContext, deps: BatchDeps, now: Date, lastSeq: number): Promise<CommandResult> {
	{
		const claim = await deps.claim(body);
		if (!claim.fresh) {
			const prev = claim.result;
			return prev.result === 'accepted' || prev.result === 'duplicate'
				? { commandId: body.commandId, result: 'duplicate', version: prev.version, ...(prev.patrolRemoved ? { patrolRemoved: true } : {}) }
				: { ...prev, commandId: body.commandId };
		}
		const detail: Record<string, unknown> = {};
		if (body.deviceSeq > lastSeq + 1) detail.gap = body.deviceSeq - lastSeq - 1;

		// 1. Scope first, for every command (also those that end up in quarantine): the patrol must
		//    belong to the competition, the item to one of the device's stations, and only the
		//    start & finish desk changes status, which in turn never records station scores.
		const scope = await deps.lookup(body);
		let result: CommandResult | null = null;
		if (!scope.patrolOk) result = { commandId: body.commandId, result: 'rejected', reason: 'Okänd patrull' };
		else if (body.type === 'SetStatus' && ctx.role !== 'startfinish')
			result = { commandId: body.commandId, result: 'rejected', reason: 'Bara start & mål kan ändra status' };
		else if (body.type !== 'SetStatus' && ctx.role === 'startfinish')
			result = { commandId: body.commandId, result: 'rejected', reason: 'Start & mål rapporterar inte poäng' };
		else if (body.type !== 'SetStatus' && (!scope.stationId || !ctx.stations.includes(scope.stationId)))
			result = { commandId: body.commandId, result: 'rejected', reason: 'Kontrollen ingår inte i din behörighet' };

		// 2. Authorised but doubtful: kept for HQ to decide (never dropped, C4).
		if (!result) {
			const at = Date.parse(body.clientNow);
			const quarantineReason = ctx.revoked
				? 'Enheten är avstängd'
				: ctx.superseded
					? 'Inbjudan har ersatts av en ny kod'
					: at > ctx.grantExp * 1000 || now.getTime() > ctx.grantExp * 1000
						? 'Behörigheten hade gått ut'
						: at > now.getTime() + MAX_AHEAD_MS || at < ctx.grantIat * 1000 - MAX_BEFORE_JOIN_MS
							? 'Telefonens klocka går fel'
							: body.deviceSeq <= ctx.lastSeq
								? 'Kommandot kom i fel ordning'
								: ctx.closed
									? 'Tävlingen är avslutad'
									: null;
			if (quarantineReason) {
				result = (await deps.quarantine(body, quarantineReason))
					? { commandId: body.commandId, result: 'quarantined', reason: quarantineReason }
					: { commandId: body.commandId, result: 'rejected', reason: 'För många rapporter väntar på granskning. Kontakta tävlingsledningen.' };
			} else result = await deps.apply(body);
		}
		await deps.finish(body, result, detail);
		return result;
	}
}
