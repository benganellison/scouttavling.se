import { error } from '@sveltejs/kit';
import { refuseIfDraft, refuseIfSuspended } from '#lib/server/suspended.ts';
import { eq } from 'drizzle-orm';
import { db, schema } from '#lib/server/db/index.ts';
import { logError } from '#lib/server/errorLog.ts';
import { acquireStream, cursorFrom, frame, sseResponse } from '#lib/server/sse.ts';
import { getResults, publicTracks, showStationResults } from '#lib/server/results.ts';

const PUBLIC_KINDS = new Set(['score', 'patrol', 'competition', 'station']);
const COALESCE_MS = 10_000;

/** Rebuild the shared frame at most this often, however many streams ask for a newer one. */
const REBUILD_MS = 2_000;

const RETRY_FAILED_MS = 30_000;

type SharedFrame = string | null | { retryAt: number };

/**
 * One frame per competition, shared by every open stream: with a thousand parents watching, results
 * are computed and serialised once, not once per viewer. Rebuilt when a stream needs a newer change
 * than the frame has, at most every REBUILD_MS. null = no longer public.
 */
const shared = new Map<string, { at: number; seq: number; retryAt: number; frame: Promise<SharedFrame> }>();
function sharedFrame(competitionId: string, wantSeq: number): Promise<SharedFrame> {
	const hit = shared.get(competitionId);
	const age = hit ? Date.now() - hit.at : Infinity;
	if (hit && (Date.now() < hit.retryAt || age < REBUILD_MS || (hit.seq >= wantSeq && age < COALESCE_MS))) return hit.frame;
	const entry = { at: Date.now(), seq: hit?.seq ?? 0, retryAt: 0, frame: Promise.resolve<SharedFrame>(null) };
	entry.frame = (async () => {
		// Fresh settings every time: results are cached per change number, so computing with the row
		// from when a stream opened (e.g. style switched off since) would poison the cache.
		const [fresh] = await db.select().from(schema.competition).where(eq(schema.competition.id, competitionId));
		if (!fresh?.publicResults) return null;
		const res = await getResults(fresh, 0);
		entry.seq = res.seq;
		return frame('results', res.seq, { seq: res.seq, tracks: publicTracks(res.tracks, showStationResults(fresh)) });
	})().catch((e) => {
		logError('live: public results', e);
		entry.retryAt = Date.now() + RETRY_FAILED_MS;
		return { retryAt: entry.retryAt };
	});
	shared.set(competitionId, entry);
	return entry.frame;
}

/**
 * Public results stream. Not pushed per score: a coalescer emits the whole
 * (small) table at most every 10 s. No session needed, only publicResults.
 */
export async function GET({ params, request, url, locals, getClientAddress }) {
	const [comp] = await db.select().from(schema.competition).where(eq(schema.competition.slug, params.slug)).limit(1);
	if (!comp || !comp.publicResults) error(404, 'Resultaten är inte publicerade');
	refuseIfSuspended(comp);
	await refuseIfDraft(comp, locals.user?.id);
	const cursor = await cursorFrom(request, url, comp.id);
	// Limit open streams per client and in total (the page falls back to its own reconnect/poll).
	const release = acquireStream(getClientAddress());
	if (!release) return new Response('För många öppna anslutningar', { status: 429, headers: { 'retry-after': '30' } });
	let timer: ReturnType<typeof setTimeout> | null = null;
	let closed = false;
	let lastEmit = 0;
	let pendingSeq = cursor;
	return sseResponse(
		request,
		comp.id,
		cursor,
		(rows, send) => {
			const relevant = rows.filter((r) => PUBLIC_KINDS.has(r.kind));
			pendingSeq = rows[rows.length - 1].seq;
			if (relevant.length === 0 || timer) return;
			const emit = async () => {
				timer = null;
				lastEmit = Date.now();
				const f = await sharedFrame(comp.id, pendingSeq);
				if (f !== null && typeof f === 'object') return emitAt(f.retryAt);
				send(f ?? frame('closed', pendingSeq, {}));
			};
			const emitAt = (time: number) => {
				if (closed) return;
				if (timer) clearTimeout(timer);
				timer = setTimeout(emit, Math.max(0, time - Date.now()));
			};
			emitAt(lastEmit + COALESCE_MS);
		},
		undefined,
		() => {
			closed = true;
			if (timer) clearTimeout(timer);
			release();
		}
	);
}
