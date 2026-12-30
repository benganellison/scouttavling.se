/**
 * Forgetting a competition: personal data must not stay on volunteers' phones. When to forget is
 * FieldApp's (app.svelte.ts); a sync that is under way must not bring anything back (sync.ts, pull).
 */
import type { FieldDB } from './db.ts';

/**
 * Removes what the phone holds about a competition: patrol list (with contact phones on the desk),
 * scores, statuses, messages, sent reports. `keepUnsent`: reports not yet accepted stay (and the
 * grant, so the volunteer can re-join and send them); otherwise everything, grant included, goes.
 */
export async function forgetCompetition(db: FieldDB, slug: string, { keepUnsent }: { keepUnsent: boolean }) {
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

/**
 * Data about competitions this phone has no grant for. Earlier versions could write the patrol list
 * back when the competition was removed during a sync, and nothing else would ever remove it.
 */
export async function forgetLeftovers(db: FieldDB) {
	await db.transaction('rw', [db.packs, db.scores, db.statuses, db.reads, db.outbox, db.grants], async () => {
		const joined = new Set(await db.grants.toCollection().primaryKeys());
		for (const slug of await db.packs.toCollection().primaryKeys()) {
			if (!joined.has(slug)) await forgetCompetition(db, slug, { keepUnsent: false });
		}
	});
}
