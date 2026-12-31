/** The patrol a page was opened for, which may be removed while the page is open. Call it while the component is set up. */
import type { FieldApp, PackPatrol } from './app.svelte.ts';

export function patrolOnPage(app: FieldApp, nr: () => number) {
	let last = $state.raw<{ nr: number; patrol: PackPatrol } | null>(null);
	const listed = $derived(app.patrolByNumber.get(nr()) ?? null);
	$effect.pre(() => {
		if (listed) last = { nr: nr(), patrol: listed };
	});
	const was = $derived(!listed && last?.nr === nr() ? last.patrol : null);
	/** Under another number now. */
	const renumbered = $derived(was && (app.patrolById.get(was.id) ?? null));
	return {
		/** Null when no such patrol is in the pack. */
		get patrol() {
			return listed ?? renumbered;
		},
		/** As it was, when it has left the pack since the page was opened. */
		get gone() {
			return renumbered ? null : was;
		}
	};
}
