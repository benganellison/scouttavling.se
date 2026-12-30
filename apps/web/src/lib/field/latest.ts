/**
 * Reads of the same data can finish in another order than they started, and a liveQuery that began
 * before a write can report after it. `Latest` lets a result through only when no read started later
 * has already been shown, so what was read after a write is never replaced by what was there before.
 */
export class Latest<T> {
	private started = 0;
	private shown = 0;

	constructor(
		private query: () => Promise<T>,
		private show: (value: T) => void
	) {}

	/** For liveQuery: starts a read, to be given to `apply` when it is done. */
	read = async (): Promise<{ n: number; value: T }> => {
		const n = ++this.started;
		return { n, value: await this.query() };
	};

	apply = ({ n, value }: { n: number; value: T }) => {
		if (n < this.shown) return;
		this.shown = n;
		this.show(value);
	};

	/** Reads now and shows it: everything written before the call is there when this returns. */
	async refresh() {
		this.apply(await this.read());
	}
}
