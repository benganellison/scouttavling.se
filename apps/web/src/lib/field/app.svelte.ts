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
import { forgetCompetition, forgetLeftovers } from './forget.ts';
import { HeldPack } from './heldPack.ts';
import { Latest } from './latest.ts';
import { bannerFor, correction, leadConflicts, LeadDesk, type LeadDeed, type LeadResult } from './lead.ts';
import type { PatrolStatus } from './protocol.ts';
import { PhoneReports, ReportView, type OpenConflict, type SaveEntry } from './reports.ts';
import { AuthError, SyncEngine } from './sync.ts';

export const UNDO_MS = 10_000;
const FLUSH_DELAY_MS = 3_000;
const TICK_MS = 10_000;
const MAX_BACKOFF_MS = 120_000;
/** How long a station lead's decision waits for a sync that is under way. */
const LEAD_LOCK_MS = 10_000;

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

	/** See holdPack. Only in memory. */
	private keptPack = $state.raw<Pack | null>(null);
	private held = new HeldPack((pack) => (this.keptPack = pack));
	/** Held since a write that failed, until the page is left (dropKeptPack). */
	private afterFailure: (() => void)[] = [];
	/** Something covers the page and must be answered first: what is outside it can't be used. */
	modalOpen = $state(false);
	pack = $derived(this.packRow?.pack ?? this.keptPack);
	stationId = $derived(this.grant?.stationId ?? this.pack?.myStationIds[0] ?? null);
	station = $derived(this.pack?.stations.find((s) => s.id === this.stationId) ?? null);
	items = $derived((this.pack?.items ?? []).filter((i) => i.stationId === this.stationId));
	patrols = $derived(this.pack?.patrols ?? []);
	patrolById = $derived(new Map(this.patrols.map((p) => [p.id, p])));
	patrolByNumber = $derived(new Map(this.patrols.map((p) => [p.number, p])));
	private displayName = $derived(this.grant?.displayName ?? '');
	private view = $derived.by(
		() =>
			new ReportView({
				slug: this.slug,
				displayName: this.displayName,
				scores: this.scores,
				outbox: this.outbox,
				statuses: this.statuses,
				conflicts: this.pack?.conflicts,
				items: this.pack?.items,
				patrols: this.pack?.patrols
			})
	);
	statusOverride = $derived(this.view.statusOverride);
	pendingCount = $derived(this.view.pendingCount);
	pendingNoteCount = $derived(this.view.pendingNoteCount);
	/** Open conflicts this phone has a report in, at any of its stations. */
	conflicts = $derived(this.view.conflicts);
	conflictCount = $derived(this.view.conflictCount);
	/** Every open conflict at the station, when this phone is a station lead (kontrollansvarig); else null. */
	leadConflicts = $derived(leadConflicts(this.pack));
	isLead = $derived(this.leadConflicts !== null);
	banner = $derived(bannerFor(this.conflicts, this.leadConflicts));
	/** A decision is on its way. */
	deciding = $state(false);
	rejectedCount = $derived(this.view.rejectedCount);
	/** Reports about removed patrols that the volunteer has not been told about (RemovedNotice.svelte). */
	removedNotice = $derived(this.view.removedNotice);
	/** What is unsent, refused or in quarantine about patrols that are not in the pack. */
	gone = $derived(this.view.gone);
	/** The phone is disconnected, or its permission has expired: nothing more can be saved. */
	lostAccess = $derived(!!this.authProblem || !this.packRow);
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
	private lead: LeadDesk;
	private scoreRows = new Latest(
		() => this.db.scores.where('slug').equals(this.slug).toArray(),
		(v) => (this.scores = v)
	);
	private outboxRows = new Latest(
		() => this.db.outbox.where('slug').equals(this.slug).sortBy('createdAt'),
		(v) => (this.outbox = v)
	);
	private storedPack = new Latest(
		() => this.db.packs.get(this.slug),
		(v) => {
			this.held.stored(v?.pack ?? null);
			this.packRow = v ?? null;
			if (!v?.pack.lead) this.lead.forget();
		}
	);

	constructor(slug: string) {
		this.slug = slug;
		this.engine = new SyncEngine(this.db, slug);
		this.reports = new PhoneReports(this.db, slug);
		this.lead = new LeadDesk(this.db, slug, this.engine);
	}

	// ---------- lifecycle ----------

	async init() {
		const db = this.db;
		const slug = this.slug;
		const [grant, packRow] = await Promise.all([db.grants.get(slug), db.packs.get(slug)]);
		this.grant = grant ?? null;
		this.packRow = packRow ?? null;
		await forgetLeftovers(db);
		// Before any screen: the score page fills in this phone's earlier report once, when it opens.
		await this.refresh();
		this.subs.push(
			liveQuery(this.scoreRows.read).subscribe(this.scoreRows.apply),
			liveQuery(this.outboxRows.read).subscribe(this.outboxRows.apply),
			liveQuery(() => db.statuses.where('slug').equals(slug).toArray()).subscribe((v) => (this.statuses = v)),
			liveQuery(this.storedPack.read).subscribe(this.storedPack.apply),
			liveQuery(() => db.grants.get(slug)).subscribe((v) => (this.grant = v ?? null))
		);
		// Personal data must not stay on volunteers' phones after the competition: a week after the
		// permission expired, everything about it goes, also on phones that never synced again.
		if (this.grant && this.grant.exp * 1000 < Date.now() - FORGET_AFTER_MS) {
			await forgetCompetition(db, slug, { keepUnsent: false });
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

	/** What this phone itself has reported for the item (ReportView.own). */
	own(patrolId: string, itemId: string) {
		return this.view.own(patrolId, itemId);
	}

	/** Who has already reported the patrol at this station (ReportView.earlier). */
	earlier(patrolId: string) {
		return this.view.earlier(patrolId, this.itemIds());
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

	/** The score in a conflict, when none of the reports explains it (ReportView.scoreApart). */
	scoreApart(conflict: OpenConflict) {
		return this.view.scoreApart(conflict, this.itemIds());
	}

	/** Only HQ can decide what is reported about the patrol here (ReportView.hqDecides). */
	hqDecides(patrolId: string) {
		return this.view.hqDecides(patrolId, this.itemIds());
	}

	/** This phone has something about the patrol at the station that is not sent yet. */
	waiting(patrolId: string, stationId: string) {
		return this.view.waiting(
			patrolId,
			(this.pack?.items ?? []).filter((i) => i.stationId === stationId).map((i) => i.id)
		);
	}

	/** For a lead: the scores at this station, and what can be done about each (lead.ts, correction). */
	leadScores(patrolId: string) {
		const conflict = this.leadConflicts?.find((c) => c.patrolId === patrolId && c.stationId === this.stationId);
		return this.items.map((item) => {
			const row = this.view.row(patrolId, item.id);
			return { item, server: row?.server ?? null, can: this.isLead ? correction(row, conflict) : ('none' as const) };
		});
	}

	/** "Rätta poängen" is offered. */
	canCorrect(patrolId: string) {
		return this.isLead && this.leadScores(patrolId).some((s) => s.can === 'correct');
	}

	/** Conflicts to look at on the phone's other stations. */
	conflictsElsewhere = $derived(this.view.conflictsElsewhere(this.stationId));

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

	/**
	 * After a write: the screens show it when the caller goes on. liveQuery alone would show it a moment
	 * later, and a page opened in between would start from the report that was just withdrawn.
	 */
	private async refresh() {
		try {
			await Promise.all([this.scoreRows.refresh(), this.outboxRows.refresh()]);
		} catch {
			/* what was written is stored all the same, and liveQuery shows it */
		}
	}

	/**
	 * Keeps the pack in memory until the returned function is called. When the phone loses its access the
	 * stored pack is deleted, and without this the page would go with it, and what the volunteer has
	 * entered there. A page that holds the pack must let go of it when it is left.
	 */
	holdPack(): () => void {
		return this.held.hold(this.pack);
	}

	/** Holds the pack from just before a write until it has succeeded or, if not, the page is left (dropKeptPack). */
	private async keepPack<T>(write: () => Promise<T>): Promise<T> {
		const release = this.holdPack();
		try {
			const done = await write();
			await this.refresh();
			release();
			this.dropKeptPack();
			return done;
		} catch (e) {
			this.afterFailure.push(release);
			throw e;
		}
	}

	dropKeptPack() {
		this.afterFailure.splice(0).forEach((release) => release());
	}

	/** Throws when nothing was saved; the page then stays until the volunteer leaves it (keepPack). */
	async saveScores(patrol: { id: string; number: number }, entries: SaveEntry[]): Promise<string> {
		const groupId = await this.keepPack(() => this.reports.save(patrol.id, entries, patrol.number));
		this.flushSoon();
		return groupId;
	}

	/** The comment on this phone's report at the selected station. Throws like saveScores. */
	async setNote(patrolId: string, note: string): Promise<void> {
		await this.keepPack(() => this.reports.setNote(patrolId, this.itemIds(), note));
		this.flushSoon();
	}

	/** "Ta bort" and "Ta tillbaka min rapport": withdraws every item of the station this phone has reported. Throws like saveScores. */
	async voidPatrol(patrolId: string): Promise<string> {
		const groupId = await this.keepPack(() => this.reports.withdraw(patrolId, this.itemIds()));
		this.flushSoon();
		return groupId;
	}

	async setStatus(patrolId: string, status: PatrolStatus): Promise<string> {
		const groupId = await this.reports.setStatus(patrolId, status);
		this.flushSoon();
		return groupId;
	}

	async undo(groupId: string) {
		const queued = await this.reports.undo(groupId);
		await this.refresh();
		if (queued) this.flushSoon();
	}

	/** A report the server refused: remove it from the log, then fetch what the server has. */
	async dismissProblem(patrolId: string) {
		await this.reports.dismissRefused(patrolId, this.itemIds());
		void this.syncNow();
	}

	/** The volunteer has read the notice about removed patrols. */
	async dismissRemoved() {
		await this.reports.dismissRemoved((this.removedNotice?.patrols ?? []).map((p) => p.id));
		await this.refresh();
	}

	/** Refused, about a patrol that is not in the pack: remove it from the phone. */
	async dismissGone(patrolId: string) {
		await this.reports.dismissGone(patrolId);
		await this.refresh();
	}

	async markRead(messageId: string) {
		const db = this.db;
		const row = await db.packs.get(this.slug);
		if (row) await db.packs.put({ ...row, pack: { ...row.pack, messages: row.pack.messages.map((m) => (m.id === messageId ? { ...m, read: true } : m)) } });
		await db.reads.put({ key: `${this.slug}|${messageId}`, slug: this.slug, messageId });
		this.flushSoon(0);
	}

	async selectStation(stationId: string) {
		if (!this.grant) return;
		await this.db.grants.update(this.slug, { stationId });
		// At once, not when liveQuery gets to it: the caller goes on to show something there.
		this.grant = (await this.db.grants.get(this.slug)) ?? null;
	}

	// ---------- a station lead's decisions ----------

	/**
	 * Decides or corrects, with a connection or not at all: nothing is queued. When this returns, the
	 * screens show what the phone has fetched since. Null: the phone has lost its access.
	 */
	async decide(deed: LeadDeed): Promise<LeadResult | null> {
		this.deciding = true;
		// While another sync holds the lock, which a poor connection can make long.
		let result: LeadResult | null = { state: 'unreached', sent: false, fresh: false };
		const waited = new AbortController();
		const timer = setTimeout(() => waited.abort(), LEAD_LOCK_MS);
		const run = async () => {
			clearTimeout(timer);
			result = await this.lead.send(deed);
		};
		try {
			const locks = typeof navigator !== 'undefined' ? navigator.locks : undefined;
			if (locks?.request) await locks.request(`st-sync-${this.slug}`, { signal: waited.signal }, run);
			else await run();
		} catch (e) {
			if (e instanceof AuthError) {
				await this.loseAccess(e);
				result = null;
			} else if (!waited.signal.aborted) {
				console.error(e);
				result = { state: 'unreached', sent: true, fresh: false };
			}
		} finally {
			clearTimeout(timer);
			await Promise.all([this.refresh(), this.storedPack.refresh().catch(() => {})]);
			this.deciding = false;
		}
		if (result?.fresh) {
			this.online = true;
			this.lastSyncAt = Date.now();
			this.lastFailedAt = null;
		}
		return result;
	}

	/**
	 * No longer connected (expired, disconnected, new code): drop the patrol list, contact phones,
	 * messages and sent reports. Unsent reports stay for a re-join.
	 */
	private async loseAccess(e: AuthError) {
		this.authProblem = e.message;
		await forgetCompetition(this.db, this.slug, { keepUnsent: true });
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
				this.authProblem = null; // joined again, in another tab
				this.online = true;
			} catch (e) {
				if (e instanceof AuthError) {
					await this.loseAccess(e);
				} else {
					this.failures++;
					this.lastFailedAt = Date.now();
					if (typeof navigator !== 'undefined' && !navigator.onLine) this.online = false;
				}
			} finally {
				this.syncing = false;
				const backoff = this.failures ? Math.min(TICK_MS * 2 ** (this.failures - 1), MAX_BACKOFF_MS) * (0.8 + Math.random() * 0.4) : TICK_MS;
				this.schedule((this.pendingCount || this.pendingNoteCount) && !this.failures ? Math.min(backoff, FLUSH_DELAY_MS) : backoff);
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
