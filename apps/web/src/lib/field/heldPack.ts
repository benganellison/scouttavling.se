/**
 * The pack a page keeps in memory while it is open. When the phone loses its access the stored pack is
 * deleted, and without this the page would go with it, and what the volunteer has entered there. It
 * follows the stored pack, so what a station lead no longer may have leaves it too. Never written back.
 */
import type { Pack } from './db.ts';

/** The pack without what only a station lead gets: others' conflicts and comments. */
export function withoutLead(pack: Pack): Pack {
	const { lead: _, ...rest } = pack;
	return { ...rest, scores: pack.scores.map(({ othersReported: __, ...s }) => s) };
}

export class HeldPack {
	private kept: Pack | null = null;
	private holds = new Set<symbol>();

	/** `show` is told whenever what is kept changes. */
	constructor(private show: (pack: Pack | null) => void) {}

	private keep(pack: Pack | null) {
		this.kept = pack;
		this.show(pack);
	}

	/** Keeps `pack` until the returned function is called. A page that holds it must let go when it is left. */
	hold(pack: Pack | null): () => void {
		const hold = Symbol('hold');
		this.holds.add(hold);
		this.keep(pack);
		return () => {
			this.holds.delete(hold);
			// Not at once: a page lets go while Svelte is taking it down, and the layout around it must not lose
			// the pack in the middle of that. The next page may also have taken hold of it by then.
			queueMicrotask(() => {
				if (!this.holds.size) this.keep(null);
			});
		};
	}

	/** The stored pack changed; null: it is deleted. */
	stored(pack: Pack | null) {
		if (!this.holds.size) return;
		if (pack) this.keep(pack);
		else if (this.kept?.lead) this.keep(withoutLead(this.kept));
	}
}
