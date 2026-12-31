/** Which way a patrol or member was removed: by an organiser in the app, by the contact, or by a file without them. */
export const REMOVED_VIA = ['organiser', 'manage_link', 'import'] as const;
export type RemovedVia = (typeof REMOVED_VIA)[number];
