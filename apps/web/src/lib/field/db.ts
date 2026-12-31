/**
 * The device's local store (03 §3.2): IndexedDB via Dexie. Everything the
 * field UI shows is read from here; every write goes to the outbox first.
 */
import Dexie, { type EntityTable } from 'dexie';
import type { DecidedBy } from '@scouttavling/domain';
import type { CommandResult, CommandType, OwnReport, PatrolStatus, Snapshot } from './protocol.ts';

export type Pack = Snapshot;

export interface GrantRow {
	slug: string;
	grant: string;
	deviceId: string;
	/** Non-extractable ECDSA P-256 private key (structured-cloned CryptoKey). */
	privateKey: CryptoKey;
	publicJwk: JsonWebKey;
	displayName: string;
	role: 'station_volunteer' | 'startfinish';
	stations: string[];
	exp: number;
	/** Next deviceSeq to assign (assigned at signing time, strictly increasing). */
	nextSeq: number;
	/** base64url SHA-256 of the last signed command JWS (hash chain). */
	lastHash: string | null;
	joinedAt: number;
	/** Selected station when the grant covers several. */
	stationId: string | null;
}

export interface PackRow {
	slug: string;
	pack: Pack;
	cursor: number;
	fetchedAt: number;
	/** serverTime − deviceTime (ms), from the last snapshot round-trip. */
	offsetMs: number;
	/** PACK_FORMAT of the app that fetched it; missing in rows from before it was introduced. */
	format?: number;
}

/**
 * Raise when the app starts to use something new in the pack: a pack fetched by an older version is
 * then fetched once in full, instead of only when something changes. 2: conflicts, own reports. 3: station
 * leads, and who decided a score.
 */
export const PACK_FORMAT = 3;

export type OutboxState = 'pending' | 'accepted' | 'duplicate' | 'conflict' | 'rejected' | 'quarantined';

export interface LocalValue {
	value: number;
	style: number | null;
	points: number;
	stylePoints: number;
	state: 'active' | 'void';
	/**
	 * When the report was made. Changing a report keeps its time, as the server does. For a withdrawal
	 * (`void`): when it was withdrawn.
	 */
	at: number;
	commandId: string;
}

export interface OutboxRow {
	commandId: string;
	slug: string;
	/** One save (all items of a station for one patrol) = one group; undo works per group. */
	groupId: string;
	createdAt: number;
	type: CommandType;
	payload: Record<string, unknown> & { patrolId: string };
	baseVersion: number | null;
	/** Wait for this earlier command's result before signing, and take baseVersion from it (own unsynced edits). */
	baseFrom: string | null;
	state: OutboxState;
	deviceSeq?: number;
	jws?: string;
	result?: CommandResult;
	sentAt?: number;
	/** What the score (or status) looked like before this command, for undo. */
	prevLocal?: LocalValue | null;
	prevStatus?: PatrolStatus;
	/** To name the patrol by when it is no longer in the pack. Never its name. Missing in rows from an older app. */
	patrolNumber?: number;
	/** The volunteer has read that the patrol is removed (`result.patrolRemoved`), or it is back: not told again. */
	removalSeen?: true;
}

export interface ServerScore {
	points: number;
	stylePoints: number;
	raw: { value: number; style: number | null };
	state: 'active' | 'void';
	version: number;
	/** When it was reported; when HQ gave the score (or the server is older), when it was last changed. */
	at: string;
	by: string;
	mine: boolean;
	/** What this phone reported, when that is known. The score may be another one. */
	own?: OwnReport;
	/** The score is this phone's report. Missing in rows from an older app or server. */
	fromMe?: boolean;
	/** Who decided the score. Missing when nobody has, and in rows from an older app or server. */
	decidedBy?: DecidedBy;
	/** For leads: another phone has reported the item. */
	othersReported?: true;
}

export interface LocalScore {
	key: string;
	slug: string;
	patrolId: string;
	itemId: string;
	server: ServerScore | null;
	/** Optimistic value from our own not-yet-confirmed command. */
	local: LocalValue | null;
	conflict: { points: number; stylePoints: number; version: number; state: string } | null;
	problem: string | null;
}

export interface LocalStatus {
	key: string;
	slug: string;
	patrolId: string;
	status: PatrolStatus;
	commandId: string;
	at: number;
}

export interface PendingRead {
	key: string;
	slug: string;
	messageId: string;
}

export class FieldDB extends Dexie {
	grants!: EntityTable<GrantRow, 'slug'>;
	packs!: EntityTable<PackRow, 'slug'>;
	outbox!: EntityTable<OutboxRow, 'commandId'>;
	scores!: EntityTable<LocalScore, 'key'>;
	statuses!: EntityTable<LocalStatus, 'key'>;
	reads!: EntityTable<PendingRead, 'key'>;

	/** `name` only differs in tests (one database per test). */
	constructor(name = 'st-field') {
		super(name);
		this.version(1).stores({
			grants: 'slug',
			packs: 'slug',
			outbox: 'commandId, slug, groupId, [slug+state], createdAt',
			scores: 'key, slug',
			statuses: 'key, slug',
			reads: 'key, slug'
		});
	}
}

let instance: FieldDB | null = null;
export function fieldDb(): FieldDB {
	instance ??= new FieldDB();
	return instance;
}

export const scoreKey = (slug: string, patrolId: string, itemId: string) => `${slug}|${patrolId}|${itemId}`;
