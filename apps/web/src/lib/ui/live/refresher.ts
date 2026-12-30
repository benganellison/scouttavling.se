const EVERY_MS = 60_000;
/** The load must come after the moment it waits for, never just before. */
const MARGIN_MS = 500;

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
	const run = async () => {
		if (!visible()) {
			missed = true;
			return;
		}
		missed = false;
		if ((await reachable()) && running) load();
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
			clearTimeout(once);
			if (ms !== null) once = setTimeout(run, ms + MARGIN_MS);
		},
		/** Call when the page's visibility changes. */
		shown() {
			if (missed) void run();
		}
	};
}
