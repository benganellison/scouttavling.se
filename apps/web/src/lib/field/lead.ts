/**
 * The station lead's part of the phone (kontrollansvarig, ADR-0008): deciding conflicts and correcting
 * scores at the lead's own station (LeadDesk), and the rules for what the screens offer. Whether the
 * phone is a lead is only ever what the pack says (`pack.lead`).
 *
 * A decision needs a connection. It is signed and sent at once, never put in the outbox and never sent
 * again by itself. LeadDesk uses only IndexedDB and the transport, so it can be tested without a
 * browser (lead.test.ts); what the screens show is FieldApp's (app.svelte.ts).
 */
import type { FieldDB, LocalScore, Pack } from './db.ts';
import { withoutLead } from './heldPack.ts';
import { signLeadRequest, uuidv7, type LeadAnswer, type LeadConflict, type LeadRefusal, type LeadRequest } from './protocol.ts';
import { concerns, type OpenConflict } from './reports.ts';
import { AuthError, type SyncEngine } from './sync.ts';

type Envelope = 'requestId' | 'deviceId' | 'competitionId' | 'clientNow';
type Deed<T> = T extends unknown ? Omit<T, Envelope> : never;
/** What the lead wants done, based on what was shown (`seen`, `baseVersion`). Never on a pack that has come since. */
export type LeadDeed = Deed<LeadRequest>;

export type LeadOutcome =
	| { state: 'done'; message: string }
	/** The server said no, and nothing changed. */
	| { state: 'refused'; code: LeadRefusal['code']; message: string }
	/**
	 * No answer. `sent`: it may have reached the server all the same; the same choice again is safe.
	 * `busy`: the server said that it has too much to do.
	 */
	| { state: 'unreached'; sent: boolean; busy?: true }
	/** The server is older than the app and has no station leads. */
	| { state: 'unsupported' };
/** `fresh`: the phone has fetched how things are now. */
export type LeadResult = LeadOutcome & { fresh: boolean };

const TIMEOUT_MS = 15_000;
/** The server answers 503 while this phone's last request is under way, which is usually over soon. */
const BUSY_MS = 2_000;

export class LeadDesk {
	/** The last request that got no answer. Only in memory. */
	private unanswered: { key: string; jws: string } | null = null;

	constructor(
		private db: FieldDB,
		private slug: string,
		private engine: SyncEngine,
		/** The browser may say that there is a network when there is none, but not so often the other way round. */
		private online: () => boolean = () => typeof navigator === 'undefined' || navigator.onLine !== false,
		private timeoutMs = TIMEOUT_MS,
		private busyMs = BUSY_MS
	) {}

	/** No longer a lead, or no longer joined. */
	forget() {
		this.unanswered = null;
	}

	/** Sends the decision and then fetches how things are. Throws AuthError when the grant no longer works. */
	async send(deed: LeadDeed): Promise<LeadResult> {
		const outcome = await this.within((signal) => this.ask(deed, signal));
		if (outcome.state === 'done' && deed.type === 'Decide') await this.changePack((p) => withoutConflict(p, deed.conflictId));
		if (outcome.state === 'refused' && outcome.code === 'not_lead') await this.dropLead();
		if (outcome.state !== 'done' && outcome.state !== 'refused') return { ...outcome, fresh: false };
		return { ...outcome, fresh: await this.within((signal) => this.pull(signal)) };
	}

	private async ask(deed: LeadDeed, signal: AbortSignal): Promise<LeadOutcome> {
		const [grant, row] = await Promise.all([this.db.grants.get(this.slug), this.db.packs.get(this.slug)]);
		if (!grant) throw new AuthError('Telefonen är inte kopplad till kontrollen. Skanna inbjudan igen.');
		if (!row) return { state: 'unreached', sent: false };
		// This phone's own report on the patrol goes first: the server then judges the choice with it counted.
		if (await this.ownWaiting(row.pack, deed)) {
			try {
				await this.engine.push(signal);
			} catch (e) {
				if (e instanceof AuthError) throw e;
				return { state: 'unreached', sent: false, ...(e instanceof Error && e.message === 'HTTP 503' ? BUSY : {}) };
			}
		}
		// The same choice, on the same grounds, is the same request: the server carries it out once.
		const key = JSON.stringify([grant.deviceId, deed]);
		if (this.unanswered?.key !== key) {
			const request = {
				...deed,
				requestId: uuidv7(),
				deviceId: grant.deviceId,
				competitionId: row.pack.competition.id,
				clientNow: new Date(Date.now() + row.offsetMs).toISOString()
			} as LeadRequest;
			this.unanswered = { key, jws: await signLeadRequest(grant.privateKey, request) };
		}
		const mayArrive = this.online();
		const body = JSON.stringify({ request: this.unanswered.jws });
		const post = () => this.engine.call('/lead', { method: 'POST', body, signal });
		try {
			let res = await post();
			if (res.status === 503) {
				await pause(this.busyMs, signal);
				if (signal.aborted) return { state: 'unreached', sent: true, ...BUSY };
				res = await post();
			}
			const answer = (await res.json().catch(() => null)) as LeadAnswer | { message?: unknown } | null;
			const outcome: LeadOutcome = signal.aborted ? { state: 'unreached', sent: true } : read(res, answer);
			if (outcome.state !== 'unreached') this.unanswered = null;
			return outcome;
		} catch (e) {
			if (!(e instanceof AuthError)) return { state: 'unreached', sent: mayArrive };
			this.unanswered = null;
			throw e;
		}
	}

	private async pull(signal: AbortSignal): Promise<boolean> {
		try {
			await this.engine.pull(signal);
			return true;
		} catch (e) {
			if (e instanceof AuthError) throw e;
			return false;
		}
	}

	private async ownWaiting(pack: Pack, deed: LeadDeed): Promise<boolean> {
		const at =
			deed.type === 'Decide'
				? pack.lead?.conflicts.find((c) => c.id === deed.conflictId)
				: { patrolId: deed.patrolId, stationId: stationOf(pack, deed.itemId) };
		if (!at) return false;
		const itemIds = pack.items.filter((i) => i.stationId === at.stationId).map((i) => i.id);
		const pending = await this.db.outbox.where('[slug+state]').equals([this.slug, 'pending']).toArray();
		return pending.some((o) => concerns(o, at.patrolId, itemIds));
	}

	/** Decided: not shown as open until the next pull, which may take a while. */
	private async changePack(change: (pack: Pack) => Pack) {
		await this.db.transaction('rw', this.db.packs, async () => {
			const row = await this.db.packs.get(this.slug);
			if (row) await this.db.packs.put({ ...row, pack: change(row.pack) });
		});
	}

	/** The server says that this phone is no lead. The next pull fetches the whole pack, whatever the cursor says. */
	private async dropLead() {
		const { db, slug } = this;
		await db.transaction('rw', db.packs, db.scores, async () => {
			const row = await db.packs.get(slug);
			if (row) await db.packs.put({ ...row, pack: withoutLead(row.pack), format: undefined });
			await db.scores
				.where('slug')
				.equals(slug)
				.modify((s) => {
					if (s.server) delete s.server.othersReported;
				});
		});
	}

	private async within<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
		const c = new AbortController();
		const timer = setTimeout(() => c.abort(), this.timeoutMs);
		try {
			return await work(c.signal);
		} finally {
			clearTimeout(timer);
		}
	}
}

const BUSY = { busy: true } as const;

const pause = (ms: number, signal: AbortSignal) =>
	new Promise<void>((done) => {
		const timer = setTimeout(done, ms);
		signal.addEventListener('abort', () => (clearTimeout(timer), done()), { once: true });
	});

function read(res: Response, body: LeadAnswer | { message?: unknown } | null): LeadOutcome {
	if (body && 'ok' in body) return body.ok ? { state: 'done', message: body.message } : { state: 'refused', code: body.code, message: body.message };
	// Not our server's answer (a log-in page on the network), or the server is in trouble.
	if (res.status === 503) return { state: 'unreached', sent: true, ...BUSY };
	if (res.ok || res.status >= 500 || res.status === 408 || res.status === 429) return { state: 'unreached', sent: true };
	if (res.status === 404) return { state: 'unsupported' };
	return { state: 'refused', code: 'invalid', message: typeof body?.message === 'string' ? body.message : 'Servern tog inte emot det.' };
}

const stationOf = (pack: Pack, itemId: string) => pack.items.find((i) => i.id === itemId)?.stationId;
const withoutConflict = (pack: Pack, id: string): Pack => (pack.lead ? { ...pack, lead: { conflicts: pack.lead.conflicts.filter((c) => c.id !== id) } } : pack);

// ---------- what the screens offer ----------

/** The open conflicts at the lead's station; null when this phone is no lead. Not about patrols HQ has deleted. */
export function leadConflicts(pack: Pack | null | undefined): LeadConflict[] | null {
	if (!pack?.lead) return null;
	const patrols = new Set(pack.patrols.map((p) => p.id));
	return pack.lead.conflicts.filter((c) => patrols.has(c.patrolId));
}

/**
 * What a lead can do about one score:
 * - `correct`: change or remove it, as a decision
 * - `own`: only this phone has reported it, so it is changed like any report of one's own
 * - `hq`: HQ has decided it, or decides the conflict it is in
 * - `none`: there is nothing to correct; it is reported as usual
 */
export type Correction = 'correct' | 'own' | 'hq' | 'none';

export function correction(row: Pick<LocalScore, 'itemId' | 'server'> | undefined, conflict?: LeadConflict): Correction {
	const s = row?.server;
	if (!s) return 'none';
	if (s.decidedBy === 'hq' || (conflict?.hqOnly && conflict.items.some((i) => i.itemId === row.itemId && i.open))) return 'hq';
	if (s.decidedBy || s.othersReported) return 'correct';
	return s.mine ? 'own' : 'none';
}

/** What the banner says: about this phone's own conflicts, or about all of them at a lead's station. */
export interface Banner {
	/** `lost`: the lead's conflicts were shown, and the phone is no longer a lead. */
	about: 'own' | 'station' | 'lost';
	count: number;
	/** `station`: how many of them only HQ can decide. */
	hq: number;
	/** The first one, for the link. */
	patrolId: string | null;
	stationId: string | null;
	/** `own`: others have reported in all of them. */
	differ: boolean;
}

/** A conflict that a lead has a report in is one conflict. */
export function bannerFor(own: readonly OpenConflict[], lead: readonly LeadConflict[] | null): Banner | null {
	if (!lead?.length) {
		if (!own.length) return null;
		return { about: 'own', count: own.length, hq: 0, patrolId: own[0].patrolId, stationId: own[0].stationId, differ: own.every((c) => !!c.others?.length) };
	}
	const key = (c: { patrolId: string; stationId: string | null }) => `${c.patrolId}|${c.stationId}`;
	const first = lead.find((c) => !c.hqOnly) ?? lead[0];
	return {
		about: 'station',
		count: new Set([...lead, ...own].map(key)).size,
		hq: lead.filter((c) => c.hqOnly).length,
		patrolId: first.patrolId,
		stationId: first.stationId,
		differ: true
	};
}

/**
 * While something is being entered (`still`) the banner stays as it was: if it came or went, the number
 * pad would move. But what only a lead may know does not stay after the role is gone.
 */
export function bannerNow(shown: Banner | null, now: Banner | null, { still, isLead }: { still: boolean; isLead: boolean }): Banner | null {
	if (!still) return now;
	if (shown?.about === 'station' && !isLead) return { about: 'lost', count: 0, hq: 0, patrolId: null, stationId: null, differ: false };
	return shown;
}

/** Who decides a conflict, in the middle of a sentence. */
export const whoDecides = (hqOnly: boolean) => (hqOnly ? 'ledningen' : 'kontrollansvarig eller ledningen');

/** What to say when a decision or correction did not go through. What was chosen or typed is still on the screen. */
export function refusalText(r: Exclude<LeadResult, { state: 'done' }>, what: 'beslutet' | 'rättningen'): string {
	switch (r.state) {
		case 'refused':
			return r.fresh || r.code === 'not_lead' ? r.message : `${r.message} Det gick inte att hämta hur det ser ut nu.`;
		case 'unsupported':
			return 'Det går inte att göra här just nu. Ring ledningen.';
		case 'unreached':
			if (r.busy) return 'Servern har mycket att göra just nu. Försök igen om en liten stund: det räknas bara en gång. Inget skickas av sig självt.';
			return r.sent
				? `Inget svar från servern, så det är osäkert om ${what} kom fram. Försök igen när du har täckning: det räknas bara en gång. Inget skickas av sig självt.`
				: 'Ingen kontakt med servern. Inget har ändrats, och inget skickas av sig självt. Försök igen när du har täckning.';
	}
}

/** What a lead has chosen in a conflict. `rest` is asked for when the report lacks an item (`missing`). */
export type ConflictChoice = Extract<LeadDeed, { type: 'Decide' }>['choice'];
