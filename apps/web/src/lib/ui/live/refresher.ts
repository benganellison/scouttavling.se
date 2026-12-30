const EVERY_MS = 60_000;
/** The load must come after the moment it waits for, never just before. */
const MARGIN_MS = 500;
/** Without contact at that moment: again after this long, since an alarm must not wait for the steady timer. */
const RETRY_MS = 5_000;

export interface RefresherOptions {
	load: () => unknown;
	/** Nothing is loaded while the page is hidden; it is made up for when it is shown again. */
	visible: () => boolean;
	reachable: () => Promise<boolean>;
}

/** The timers behind keepFresh (liveStore.svelte.ts): one steady, and one for the time the server gave. */
export function refresher({ load, visible, reachable }: RefresherOptions) {
	let steady: ReturnType<typeof setInterval> | undefined;
	let once: ReturnType<typeof setTimeout> | undefined;
	let running = false;
	let missed = false;
	/** Which of the times that have been set is the latest. */
	let turn = 0;
	/** False: there was no contact. */
	const run = async () => {
		if (!visible()) {
			missed = true;
			return true;
		}
		missed = false;
		const contact = await reachable();
		if (contact && running) load();
		return contact;
	};
	/** Until it has succeeded, unless another time is set meanwhile. */
	const runOnce = async () => {
		const mine = turn;
		if ((await run()) || !running || turn !== mine) return;
		clearTimeout(once);
		once = setTimeout(runOnce, RETRY_MS);
	};
	return {
		start() {
			running = true;
			steady = setInterval(run, EVERY_MS);
		},
		stop() {
			running = false;
			clearInterval(steady);
			clearTimeout(once);
		},
		/** Load once more after this long; null: only the steady timer. Replaces what was set before. */
		checkIn(ms: number | null) {
			turn++;
			clearTimeout(once);
			if (ms !== null) once = setTimeout(runOnce, ms + MARGIN_MS);
		},
		/** Call when the page's visibility changes. */
		shown() {
			if (missed) void runOnce();
		}
	};
}
