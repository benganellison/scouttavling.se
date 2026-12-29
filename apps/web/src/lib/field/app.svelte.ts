/**
 * Field app state (03 §3.3–3.5, contract C8): what the screens show, and when to sync.
 *
 * - Reads come from Dexie (liveQuery → $state); the UI never waits on the network.
 * - The rules for reports (save, undo, withdraw, their state) are in reports.ts, sending in sync.ts.
 * - The flusher sends ~3 s after the last change, then every 10 s, on `online`
 *   and on visibility, with exponential backoff; one tab at a time (Web Locks).
 */
import { getContext, setContext } from 'svelte';
import { liveQuery } from 'dexie';
import { parsePatrolCode, verifyPatrolCode } from '@scouttavling/domain';
import { fieldDb, type GrantRow, type LocalScore, type LocalStatus, type OutboxRow, type Pack, type PackRow } from './db.ts';
import type { PatrolStatus } from './protocol.ts';
import { PhoneReports, ReportView, type SaveEntry } from './reports.ts';
import { AuthError, SyncEngine } from './sync.ts';

export const UNDO_MS = 10_000;
const FLUSH_DELAY_MS = 3_000;
const TICK_MS = 10_000;
const MAX_BACKOFF_MS = 120_000;

export type PackItem = Pack['items'][number];
export type PackPatrol = Pack['patrols'][number];
export type PackStation = Pack['stations'][number];

export class FieldApp {
	readonly slug: string;
	ready = $state(false);
	grant = $state<GrantRow | null>(null);
	packRow = $state<PackRow | null>(null);
	scores = $state<LocalScore[]>([]);
	outbox = $state<OutboxRow[]>([]);
	statuses = $state<LocalStatus[]>([]);
	online = $state(typeof navigator === 'undefined' ? true : navigator.onLine);
	lastSyncAt = $state<number | null>(null);
	lastFailedAt = $state<number | null>(null);
	syncing = $state(false);
	authProblem = $state<string | null>(null);
	storagePersisted = $state<boolean | null>(null);
	now = $state(Date.now());

	pack = $derived(this.packRow?.pack ?? null);
	stationId = $derived(this.grant?.stationId ?? this.pack?.myStationIds[0] ?? null);
	station = $derived(this.pack?.stations.find((s) => s.id === this.stationId) ?? null);
	items = $derived((this.pack?.items ?? []).filter((i) => i.stationId === this.stationId));
	patrols = $derived(this.pack?.patrols ?? []);
	patrolById = $derived(new Map(this.patrols.map((p) => [p.id, p])));
	patrolByNumber = $derived(new Map(this.patrols.map((p) => [p.number, p])));
	private displayName = $derived(this.grant?.displayName ?? '');
	private view = $derived.by(
		() => new ReportView({ slug: this.slug, displayName: this.displayName, scores: this.scores, outbox: this.outbox, statuses: this.statuses })
	);
	statusOverride = $derived(this.view.statusOverride);
	pendingCount = $derived(this.view.pendingCount);
	conflictCount = $derived(this.view.conflictCount);
	rejectedCount = $derived(this.view.rejectedCount);
	/** The organiser closed the competition: the server no longer accepts reports. */
	closed = $derived(this.pack?.competition.status === 'closed');
	unreadCount = $derived((this.pack?.messages ?? []).filter((m) => !m.read).length);

	private timer: ReturnType<typeof setTimeout> | null = null;
	private failures = 0;
	private subs: { unsubscribe(): void }[] = [];
	private cleanup: (() => void)[] = [];
	private db = fieldDb();
	private engine: SyncEngine;
	private reports: PhoneReports;

	constructor(slug: string) {
		this.slug = slug;
		this.engine = new SyncEngine(this.db, slug);
		this.reports = new PhoneReports(this.db, slug);
	}

	// ---------- lifecycle ----------

	async init() {
		const db = this.db;
		const slug = this.slug;
		const [grant, packRow] = await Promise.all([db.grants.get(slug), db.packs.get(slug)]);
		this.grant = grant ?? null;
		this.packRow = packRow ?? null;
		this.subs.push(
			liveQuery(() => db.scores.where('slug').equals(slug).toArray()).subscribe((v) => (this.scores = v)),
			liveQuery(() => db.outbox.where('slug').equals(slug).sortBy('createdAt')).subscribe((v) => (this.outbox = v)),
			liveQuery(() => db.statuses.where('slug').equals(slug).toArray()).subscribe((v) => (this.statuses = v)),
			liveQuery(() => db.packs.get(slug)).subscribe((v) => (this.packRow = v ?? null)),
			liveQuery(() => db.grants.get(slug)).subscribe((v) => (this.grant = v ?? null))
		);
		// Personal data must not stay on volunteers' phones after the competition: a week after the
		// permission expired, everything about it goes, also on phones that never synced again.
		if (this.grant && this.grant.exp * 1000 < Date.now() - FORGET_AFTER_MS) {
			await forgetCompetition(slug, { keepUnsent: false });
		}
		this.ready = true;
		if (!this.grant) return;

		const on = () => {
			this.online = true;
			this.failures = 0;
			void this.syncNow();
		};
		const off = () => (this.online = false);
		const vis = () => document.visibilityState === 'visible' && void this.syncNow();
		addEventListener('online', on);
		addEventListener('offline', off);
		document.addEventListener('visibilitychange', vis);
		const clock = setInterval(() => (this.now = Date.now()), 1000);
		this.cleanup.push(() => {
			removeEventListener('online', on);
			removeEventListener('offline', off);
			document.removeEventListener('visibilitychange', vis);
			clearInterval(clock);
		});
		try {
			this.storagePersisted = (await navigator.storage?.persist?.()) ?? null;
		} catch {
			this.storagePersisted = null;
		}
		void this.syncNow();
	}

	destroy() {
		this.subs.forEach((s) => s.unsubscribe());
		this.cleanup.forEach((f) => f());
		if (this.timer) clearTimeout(this.timer);
	}

	// ---------- derived helpers ----------

	/** Server-estimated now (device clock corrected by the last snapshot offset). */
	serverNow(): number {
		return Date.now() + (this.packRow?.offsetMs ?? 0);
	}

	display(patrolId: string, itemId: string) {
		return this.view.score(patrolId, itemId);
	}

	patrolStatus(p: PackPatrol): PatrolStatus {
		return this.statusOverride.get(p.id)?.status ?? p.status;
	}

	eligible(p: PackPatrol, station: PackStation | null = this.station): boolean {
		if (!station) return false;
		return station.trackIds === null || (p.trackId !== null && station.trackIds.includes(p.trackId));
	}

	/** The patrol's result at this station (ReportView.stationResult). */
	stationResult(patrolId: string) {
		return this.view.stationResult(patrolId, this.itemIds());
	}

	/** The patrol's line in the log (ReportView.stationReport). */
	stationReport(patrolId: string) {
		return this.view.stationReport(patrolId, this.itemIds());
	}

	private itemIds(): string[] {
		return this.items.map((i) => i.id);
	}

	/**
	 * Resolves a scanned QR text offline (C6). Returns null for foreign codes
	 * (ignored silently), or an error message for forged / other-competition codes.
	 */
	async resolveCode(text: string): Promise<{ patrol: PackPatrol } | { error: string } | null> {
		const code = parsePatrolCode(text);
		if (!code || !this.pack) return null;
		if (code.comp !== this.slug) return { error: 'Koden gäller en annan tävling' };
		if (!(await verifyPatrolCode(this.pack.competition.patrolCodeKey, code))) return { error: 'Ogiltig QR-kod – skriv numret i stället' };
		const patrol = this.patrolByNumber.get(code.nr);
		return patrol ? { patrol } : { error: `Patrull ${code.nr} finns inte i listan` };
	}

	// ---------- writes ----------

	async saveScores(patrolId: string, entries: SaveEntry[]): Promise<string> {
		const groupId = await this.reports.save(patrolId, entries);
		this.flushSoon();
		return groupId;
	}

	/** "Ta bort" and "Ta tillbaka min rapport": withdraws every item of the station this phone has reported. */
	async voidPatrol(patrolId: string): Promise<string> {
		const groupId = await this.reports.withdraw(patrolId, this.itemIds());
		this.flushSoon();
		return groupId;
	}

	async setStatus(patrolId: string, status: PatrolStatus): Promise<string> {
		const groupId = await this.reports.setStatus(patrolId, status);
		this.flushSoon();
		return groupId;
	}

	async undo(groupId: string) {
		if (await this.reports.undo(groupId)) this.flushSoon();
	}

	/** A report the server refused: remove it from the log, then fetch what the server has. */
	async dismissProblem(patrolId: string) {
		await this.reports.dismissRefused(patrolId, this.itemIds());
		void this.syncNow();
	}

	async markRead(messageId: string) {
		const db = this.db;
		const row = await db.packs.get(this.slug);
		if (row) await db.packs.put({ ...row, pack: { ...row.pack, messages: row.pack.messages.map((m) => (m.id === messageId ? { ...m, read: true } : m)) } });
		await db.reads.put({ key: `${this.slug}|${messageId}`, slug: this.slug, messageId });
		this.flushSoon(0);
	}

	async selectStation(stationId: string) {
		if (this.grant) await this.db.grants.update(this.slug, { stationId });
	}

	// ---------- sync loop ----------

	flushSoon(delay = FLUSH_DELAY_MS) {
		this.schedule(delay);
	}

	private schedule(delay: number) {
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => void this.syncNow(), delay);
	}

	async syncNow() {
		if (!this.grant) return;
		// The browser knows it has no network: don't try (it would only wake the radio, and the failed
		// request is logged as an error). The 'online' event syncs at once; the regular check continues
		// meanwhile. ("Online" is no promise of a connection, so then we try and back off as usual.)
		if (typeof navigator !== 'undefined' && navigator.onLine === false) {
			this.online = false;
			this.schedule(TICK_MS);
			return;
		}
		const run = async () => {
			this.syncing = true;
			try {
				await this.engine.run();
				this.failures = 0;
				this.lastSyncAt = Date.now();
				this.lastFailedAt = null;
				this.online = true;
			} catch (e) {
				if (e instanceof AuthError) {
					this.authProblem = e.message;
					// No longer connected (expired, disconnected, new code): drop the patrol list, contact
					// phones, messages and sent reports. Unsent reports stay for a re-join.
					await forgetCompetition(this.slug, { keepUnsent: true });
				} else {
					this.failures++;
					this.lastFailedAt = Date.now();
					if (typeof navigator !== 'undefined' && !navigator.onLine) this.online = false;
				}
			} finally {
				this.syncing = false;
				const backoff = this.failures ? Math.min(TICK_MS * 2 ** (this.failures - 1), MAX_BACKOFF_MS) * (0.8 + Math.random() * 0.4) : TICK_MS;
				this.schedule(this.pendingCount && !this.failures ? Math.min(backoff, FLUSH_DELAY_MS) : backoff);
			}
		};
		const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
		// Another tab is syncing: try again shortly (its outbox is the same IndexedDB), never just stop.
		if (locks?.request) await locks.request(`st-sync-${this.slug}`, { ifAvailable: true }, async (lock) => (lock ? run() : this.schedule(TICK_MS)));
		else await run();
	}
}

// ---------- forgetting ----------

/** A week after the grant expired the phone forgets the competition on its own. */
const FORGET_AFTER_MS = 7 * 86400_000;

/**
 * Removes what the phone holds about a competition: patrol list (with contact phones on the desk),
 * scores, statuses, messages, sent reports. `keepUnsent`: reports not yet accepted stay (and the
 * grant, so the volunteer can re-join and send them); otherwise everything, grant included, goes.
 */
export async function forgetCompetition(slug: string, { keepUnsent }: { keepUnsent: boolean }) {
	const db = fieldDb();
	await db.transaction('rw', [db.packs, db.scores, db.statuses, db.reads, db.outbox, db.grants], async () => {
		await db.packs.delete(slug);
		await db.scores.where('slug').equals(slug).delete();
		await db.statuses.where('slug').equals(slug).delete();
		await db.reads.where('slug').equals(slug).delete();
		if (keepUnsent)
			await db.outbox
				.where('slug')
				.equals(slug)
				.and((r) => r.state !== 'pending')
				.delete();
		else {
			await db.outbox.where('slug').equals(slug).delete();
			await db.grants.delete(slug);
		}
	});
}

// ---------- joining ----------

export async function storeJoin(input: {
	slug: string;
	grant: string;
	deviceId: string;
	privateKey: CryptoKey;
	publicJwk: JsonWebKey;
	displayName: string;
	role: GrantRow['role'];
	stations: string[];
	exp: number;
}) {
	const db = fieldDb();
	const old = await db.grants.get(input.slug);
	await db.grants.put({ ...input, nextSeq: 1, lastHash: null, joinedAt: Date.now(), stationId: input.stations.length === 1 ? input.stations[0] : null });
	if (old && old.deviceId !== input.deviceId) {
		// Re-join (expired grant, new code): reports still waiting were maybe signed by the OLD key. The
		// server checks signatures against the new device and would reject them for good, so drop the
		// old signature: they are signed again by the new key and sent. Reports made well before this
		// join end up in HQ's review (clock check), never lost.
		await db.outbox
			.where('[slug+state]')
			.equals([input.slug, 'pending'])
			.modify((row) => {
				delete row.jws;
				delete row.deviceSeq;
			});
	}
	await db.packs.delete(input.slug);
}

// ---------- context ----------

const KEY = Symbol('field-app');
export const provideField = (app: FieldApp) => setContext(KEY, app);
export const useField = () => getContext<FieldApp>(KEY);

// ---------- formatting ----------

export const hhmm = (t: number | string | null | undefined) =>
	t == null ? '' : new Date(t).toLocaleTimeString('sv-SE', { hour: '2-digit', minute: '2-digit' });

export function shortTroop(troop: string): string {
	return troop.replace(/s? (sjö)?scoutkår$/i, '').replace(/ scoutkår$/i, '');
}
