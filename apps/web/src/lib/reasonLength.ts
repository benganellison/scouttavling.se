import { withoutInvisible } from './identityNumbers.ts';

export const MIN_REASON = 10;
export const MAX_REASON = 500;

/** Only what shows counts. The production image has this module for scripts/site-admin.ts: what it imports must be there too (Dockerfile). */
export const isTooShort = (reason: string) => withoutInvisible(reason).trim().length < MIN_REASON;
export const isTooLong = (reason: string) => reason.length > MAX_REASON;
