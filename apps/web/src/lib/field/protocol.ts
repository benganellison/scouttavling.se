/**
 * Field sync protocol (contracts C1–C3, 04 §3.2). Pure and environment-agnostic:
 * used by the browser (signing) and the server (parsing). No I/O here.
 *
 * A command is a compact JWS (ES256, typ `st-cmd+jwt`) signed with the device's
 * non-extractable P-256 key. WebCrypto's ECDSA output is already the raw r||s
 * form JWS expects, so no DER conversion is needed.
 */
import { PATROL_STATUSES, type DecidedBy, type PatrolStatusValue, type ScoreItemDef, type ScoreValue } from '@scouttavling/domain';
import type { Branding } from '#lib/brand/branding.ts';
import * as v from 'valibot';

export const CMD_TYP = 'st-cmd+jwt';
export const LEAD_TYP = 'st-lead+jwt';
export const GRANT_TYP = 'st-grant+jwt';
export const MAX_BATCH = 100;
/** Characters in a report's comment. */
export const NOTE_MAX = 500;

export type PatrolStatus = PatrolStatusValue;

const uuid = v.pipe(v.string(), v.regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i));
const int = v.pipe(v.number(), v.integer());

const SetScore = v.object({
	type: v.literal('SetScore'),
	payload: v.object({
		patrolId: uuid,
		itemId: uuid,
		value: int,
		style: v.nullable(int),
		note: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(NOTE_MAX))))
	})
});
const VoidScore = v.object({
	type: v.literal('VoidScore'),
	payload: v.object({ patrolId: uuid, itemId: uuid })
});
/** The comment on this phone's report at the station `itemId` belongs to: any item it has reported there. Null clears it. */
const SetNote = v.object({
	type: v.literal('SetNote'),
	payload: v.object({ patrolId: uuid, itemId: uuid, note: v.nullable(v.pipe(v.string(), v.maxLength(NOTE_MAX))) })
});
const SetStatus = v.object({
	type: v.literal('SetStatus'),
	payload: v.object({ patrolId: uuid, status: v.picklist(PATROL_STATUSES) })
});

const Envelope = v.object({
	commandId: uuid,
	deviceId: uuid,
	// Stored in an integer column: larger values would fail the whole device's sync.
	deviceSeq: v.pipe(int, v.minValue(1), v.maxValue(2_147_483_647)),
	baseVersion: v.nullable(v.pipe(int, v.minValue(0), v.maxValue(2_147_483_647))),
	/** Server-estimated time when the volunteer acted (device clock + last known offset). */
	clientNow: v.pipe(v.string(), v.isoTimestamp()),
	/** base64url SHA-256 of the previous command JWS from this device (hash chain), null for the first. */
	prev: v.nullable(v.string())
});

export const CommandSchema = v.intersect([Envelope, v.variant('type', [SetScore, VoidScore, SetNote, SetStatus])]);
export type CommandBody = v.InferOutput<typeof CommandSchema>;
export type CommandType = CommandBody['type'];
export type SetScorePayload = Extract<CommandBody, { type: 'SetScore' }>['payload'];

export function parseCommandBody(json: unknown): { ok: true; body: CommandBody } | { ok: false; reason: string } {
	const r = v.safeParse(CommandSchema, json);
	if (r.success) return { ok: true, body: r.output };
	return { ok: false, reason: 'Ogiltigt kommando: ' + r.issues.map((i) => i.message).join('; ') };
}

/**
 * With an answer that says that the command is saved: the patrol is removed (GLOSSARY.md), so it does not count
 * now. A field of its own and not a result, since older apps only know the results below. Absent from older servers.
 */
interface AboutPatrol {
	patrolRemoved?: true;
}

/** Per-command result (contract C1). */
export type CommandResult =
	| ({ commandId: string; result: 'accepted'; version: number } & AboutPatrol)
	| ({ commandId: string; result: 'duplicate'; version?: number } & AboutPatrol)
	| ({ commandId: string; result: 'conflict'; server: { points: number; stylePoints: number; version: number; state: string } } & AboutPatrol)
	| { commandId: string; result: 'quarantined'; reason: string }
	| { commandId: string; result: 'rejected'; reason: string };

// ---------- a station lead's decisions ----------

const version = v.nullable(v.pipe(int, v.minValue(0), v.maxValue(2_147_483_647)));
/** Our own fingerprint of a conflict (reports.ts, seenOf). */
const seen = v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,64}$/, 'fel värde'));
const [EARLIEST, LATEST] = [Date.UTC(2000, 0), Date.UTC(2100, 0)];
const LeadEnvelope = v.object({
	/** The same id sent again gets the same answer. */
	requestId: uuid,
	deviceId: uuid,
	competitionId: uuid,
	clientNow: v.pipe(
		v.string(),
		v.isoTimestamp(),
		v.check((s) => Date.parse(s) >= EARLIEST && Date.parse(s) < LATEST, 'telefonens klocka går fel')
	)
});
const Decide = v.object({
	type: v.literal('Decide'),
	conflictId: uuid,
	/** `seen` of the conflict the choice was made on. */
	seen,
	choice: v.variant('use', [
		v.object({ use: v.literal('report'), deviceId: uuid, rest: v.optional(v.picklist(['keep', 'drop'])) }),
		v.object({ use: v.literal('current') }),
		v.object({ use: v.literal('none') })
	])
});
/**
 * `baseVersion`: the version of the score that was shown; null when there was none. `seen`: of the open
 * conflict about the patrol at the station that was shown with it; null when none was.
 */
const shown = { patrolId: uuid, itemId: uuid, baseVersion: version, seen: v.nullable(seen) };
const Correct = v.object({ type: v.literal('Correct'), ...shown, value: int, style: v.nullable(int) });
const Remove = v.object({ type: v.literal('Remove'), ...shown });

/**
 * POST …/lead `{request: <JWS>}`: a station lead decides or corrects, with a connection. Signed like a
 * command but with its own `typ` and shape, so that it can never be queued and sent as one.
 */
export const LeadRequestSchema = v.intersect([LeadEnvelope, v.variant('type', [Decide, Correct, Remove])]);
export type LeadRequest = v.InferOutput<typeof LeadRequestSchema>;

/**
 * Why a decision was refused. `changed`: something is new since it was shown. `gone`: the conflict is
 * over. `hq`: only HQ can change it. `not_lead`: the phone is no lead at that station.
 */
export interface LeadRefusal {
	code: 'changed' | 'gone' | 'hq' | 'not_lead' | 'invalid';
	message: string;
}
/** Answer from POST …/lead. A 401 (grant problem) has only `message`, as from the other addresses. */
export type LeadAnswer = { ok: true; message: string } | ({ ok: false } & LeadRefusal);

export function parseLeadRequest(json: unknown): { ok: true; body: LeadRequest } | { ok: false; reason: string } {
	const r = v.safeParse(LeadRequestSchema, json);
	if (r.success) return { ok: true, body: r.output };
	return { ok: false, reason: 'Ogiltig begäran: ' + r.issues.map((i) => i.message).join('; ') };
}

// ---------- encoding helpers ----------

export function b64url(bytes: Uint8Array | ArrayBuffer): string {
	const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
	let s = '';
	for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
	return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
	const pad = s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4);
	const bin = atob(pad);
	const out = new Uint8Array(bin.length);
	for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
	return out;
}

const enc = new TextEncoder();

export async function sha256b64url(text: string): Promise<string> {
	return b64url(await crypto.subtle.digest('SHA-256', enc.encode(text)));
}

/** UUIDv7 (RFC 9562): 48-bit unix ms timestamp, then random bits. Time-ordered (C2). */
export function uuidv7(now = Date.now()): string {
	const b = crypto.getRandomValues(new Uint8Array(16));
	let ts = now;
	for (let i = 5; i >= 0; i--) {
		b[i] = ts % 256;
		ts = Math.floor(ts / 256);
	}
	b[6] = (b[6] & 0x0f) | 0x70;
	b[8] = (b[8] & 0x3f) | 0x80;
	const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
	return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

// ---------- device key + signing (browser, also works in Node ≥ 20) ----------

/** Creates the device key pair. The private key is non-extractable; only the public JWK leaves the device. */
export async function generateDeviceKey(): Promise<{ privateKey: CryptoKey; publicJwk: JsonWebKey }> {
	const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign', 'verify']);
	const jwk = await crypto.subtle.exportKey('jwk', pair.publicKey);
	return { privateKey: pair.privateKey, publicJwk: { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y } };
}

/** Compact ES256 JWS with `typ: st-cmd+jwt`. */
export async function signCommand(privateKey: CryptoKey, body: CommandBody): Promise<string> {
	return signJws(privateKey, { alg: 'ES256', typ: CMD_TYP, kid: body.deviceId }, body);
}

/** Compact ES256 JWS with `typ: st-lead+jwt`. */
export async function signLeadRequest(privateKey: CryptoKey, body: LeadRequest): Promise<string> {
	return signJws(privateKey, { alg: 'ES256', typ: LEAD_TYP, kid: body.deviceId }, body);
}

export async function signJws(privateKey: CryptoKey, header: Record<string, unknown>, payload: unknown): Promise<string> {
	const input = `${b64url(enc.encode(JSON.stringify(header)))}.${b64url(enc.encode(JSON.stringify(payload)))}`;
	const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privateKey, enc.encode(input));
	return `${input}.${b64url(sig)}`;
}

/** Reads a JWS payload without verifying it (client-side display of the grant). */
export function peekJws<T>(jws: string): T {
	return JSON.parse(new TextDecoder().decode(b64urlDecode(jws.split('.')[1] ?? '')));
}

export interface GrantClaims {
	iss: string;
	sub: string;
	jti: string;
	cid: string;
	role: 'station_volunteer' | 'startfinish';
	stations: string[];
	gen: number;
	name: string;
	iat: number;
	exp: number;
	cnf: { jkt: string };
}

/** POST /api/v1/join answer: the device grant and what the phone stores with it (04 §3.5). */
export interface JoinResponse {
	grant: string;
	deviceId: string;
	slug: string;
	role: 'station_volunteer' | 'startfinish';
	stations: string[];
	displayName: string;
	exp: number;
	publicKeys: JsonWebKey[];
	/** Joined as station lead. Only what to say at the join: the snapshot tells whether the phone is one now. */
	lead?: true;
}

/** A phone's own active report on one item. */
export interface OwnReport {
	points: number;
	stylePoints: number;
	raw: { value: number; style: number | null };
	/** When it was made on the phone. */
	at: string;
}

export interface ReportedValue {
	itemId: string;
	points: number;
	stylePoints: number;
}

/** An open conflict, as shown to a volunteer with a report in it. Others' comments are for HQ and the station's leads only. */
export interface PackConflict {
	patrolId: string;
	stationId: string;
	/** `at`: when the report was made on the phone. */
	own: { at: string; note: string | null; values: ReportedValue[] };
	others: { by: string; at: string; values: ReportedValue[] }[];
	/** Only HQ can decide it, no station lead. */
	hqOnly?: true;
}

/** An open conflict at a lead's station, as HQ sees it. Arrays with one value per item follow `items`. */
export interface LeadConflict {
	id: string;
	patrolId: string;
	stationId: string;
	/** When it opened. */
	at: string;
	hqOnly: boolean;
	/** Somebody has decided before: the score can also be kept (`current`) or removed (`none`). */
	decidedBefore: boolean;
	/** Sent back with the decision. */
	seen: string;
	/** `apart`: the score comes from none of the reports. `decidedBy`: absent when nobody has decided. */
	items: { itemId: string; open: boolean; score: ScoreValue | null; apart: boolean; decidedBy?: DecidedBy }[];
	/** Oldest first. */
	reports: {
		/** To choose it. */
		deviceId: string;
		by: string;
		/** On the phone, when the patrol was reported. */
		at: string;
		withdrawn: boolean;
		/** Per item; null = not reported. */
		values: (ScoreValue | null)[];
		note: string | null;
		/** Per item: the score comes from this report. */
		counts: boolean[];
		/** Every score here comes from this report. */
		countsNow: boolean;
		/** Items with a score that it says nothing about: choosing it needs `rest`. */
		missing: string[];
		partlyAgrees: boolean;
		/** This phone's own. */
		mine: boolean;
	}[];
}

/**
 * The station pack (C1 pull, GET …/snapshot): what a phone stores in IndexedDB and works from
 * offline. It is a versioned wire format: change it backward-compatibly (phones may hold an older
 * pack for days), never by accident through a server query.
 */
export interface Snapshot {
	unchanged: false;
	cursor: number;
	serverTime: string;
	device: { id: string; displayName: string; role: 'station_volunteer' | 'startfinish'; revoked: boolean; superseded: boolean };
	competition: {
		id: string;
		slug: string;
		name: string;
		styleEnabled: boolean;
		backupMode: boolean;
		hqPhone: string | null;
		patrolCodeKey: string;
		status: 'draft' | 'live' | 'closed';
		startDate: string;
		endDate: string;
		branding: Branding;
	};
	myStationIds: string[];
	stations: { id: string; code: string; name: string; sort: number; dayId: string | null; startable: boolean; trackIds: string[] | null; items: number }[];
	items: (ScoreItemDef & { stationId: string })[];
	tracks: { id: string; name: string; color: string | null }[];
	patrols: {
		id: string;
		number: number;
		name: string;
		trackId: string | null;
		track: string;
		troop: string;
		status: PatrolStatus;
		startStationId: string | null;
		/** Start & finish desk only. */
		phone?: string | null;
	}[];
	scores: {
		patrolId: string;
		itemId: string;
		points: number;
		stylePoints: number;
		raw: { value: number; style: number | null };
		state: 'active' | 'void';
		version: number;
		/** When the server last changed the score. */
		at: string;
		/** When it was reported, on the phone that did. Absent from older servers, and when HQ gave the score. */
		madeAt?: string;
		by: string;
		/** This phone has reported the item (another phone may have reported it too). */
		mine: boolean;
		/** With `mine`: what this phone reported, which may not be the score. Absent from older servers. */
		own?: OwnReport;
		/** The score is this phone's report, and not only the same points. Absent from older servers. */
		fromMe?: boolean;
		/** This phone's report is part of a conflict nobody has decided yet. */
		contested: boolean;
		/** Somebody has decided the score, so a volunteer can't change it. Absent when nobody has, and from older servers. */
		decidedBy?: DecidedBy;
		/** For leads: another phone has reported the item, so changing the score is a correction. */
		othersReported?: true;
	}[];
	/** Open conflicts this phone has a report in. Absent from older servers. */
	conflicts?: PackConflict[];
	/** Present only when this phone is a station lead now: every open conflict at its station, oldest first. */
	lead?: { conflicts: LeadConflict[] };
	/** Start & finish desk: per-patrol progress (stations done, points, last seen, times). */
	progress: Record<
		string,
		{
			stationsDone: number;
			points: number;
			lastSeenAt: string | null;
			lastStationId: string | null;
			startedAt: string | null;
			finishedAt: string | null;
			campAt: string | null;
		}
	>;
	messages: { id: string; title: string; body: string; important: boolean; createdAt: string; read: boolean }[];
}

/** Nothing that concerns this phone changed since `since`. */
export interface SnapshotUnchanged {
	unchanged: true;
	cursor: number;
	serverTime: string;
}
