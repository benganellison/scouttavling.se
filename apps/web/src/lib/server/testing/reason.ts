import { keptReason, type KeptReason } from '../keptReason.ts';

/** An invented reason, for a test that needs one already checked. */
export function aReason(text: string): KeptReason {
	const r = keptReason(text, { memberNos: [] });
	if ('error' in r) throw new Error(r.error);
	return r.reason;
}
