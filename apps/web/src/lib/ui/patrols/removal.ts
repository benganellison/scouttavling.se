/** What the pages about removed patrols and members show, and how it is worded (server and browser). */
import type { RemovedVia } from '#lib/removedVia.ts';

/** The answer to restore and "Radera permanent". `full`: the patrol that is restored only after a yes to one too many. */
export interface RemovalAnswer {
	tone: 'ok' | 'warn';
	text: string;
	full?: string;
}

/** What was just removed and can be undone. `told`: by somebody who may not restore it. */
export type Undo =
	| { kind: 'patrol'; ids: string[]; number: number; name: string }
	| { kind: 'members'; ids: string[]; number: number; name: string; members: string[] }
	| { kind: 'told'; count: number };

/** Must change when removal of personal data becomes automatic (ADR-0011). */
export const KEPT_UNTIL = 'Uppgifterna finns kvar tills en ägare tar bort tävlingens personuppgifter. Det görs för hand efter tävlingen.';

const WHEN = new Intl.DateTimeFormat('sv-SE', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Stockholm' });

/** "31 dec. 14:05 av Kim Testsson", "… via patrullens länk", "… vid import av Kim Testsson". */
export function removedText(r: { removedAt: Date; removedBy: string | null; removedVia: RemovedVia | null }): string {
	const who = r.removedBy ? ` av ${r.removedBy}` : '';
	const way = { organiser: who, manage_link: ' via patrullens länk', import: ` vid import${who}` }[r.removedVia ?? 'organiser'];
	return WHEN.format(r.removedAt) + way;
}
