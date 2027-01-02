/** What the server and the command line (scripts/site-admin.ts) share about locks. Kit-free. */

/**
 * The key of an account's advisory lock (docs/architecture/02 §19): held shared by whoever saves something with the
 * account (`holdAccount`, right.ts), and alone by what ends a right of the account. Whoever asked first comes first.
 */
export const accountLockKey = (userId: string): string => BigInt.asIntN(64, BigInt(`0x${userId.replaceAll('-', '').slice(0, 16)}`)).toString();

/** The key of an organisation number's advisory lock: held by whoever gives an organisation that number (organisations.ts). */
export const orgNoLockKey = (orgNo: string): string => BigInt(orgNo).toString();

/** PostgreSQL's lock_not_available (lock_timeout), query_canceled (statement_timeout) and deadlock_detected. */
export const GAVE_UP_WAITING = ['55P03', '57014', '40P01'];
