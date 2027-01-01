/**
 * Addresses a competition or series may not take. Every top-level route (scouttavling.se/<x>) is
 * here, because scouttavling.se/<slug> is the short address of a competition or series and the
 * route would win. So is every route beside /admin/<slug>. slugs.test.ts fails when one of these route
 * folders is missing from the list. The rest are words kept free for later (ny, serie, …).
 */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
	// top-level routes
	'admin',
	'api',
	'arkiverad',
	'auth',
	'f',
	'folj',
	'healthz',
	'j',
	'login',
	'm',
	'media',
	'p',
	'personuppgifter',
	'r',
	'site-admin',
	't',
	// pages beside a competition's under /admin
	'new',
	'o',
	'series',
	// kept free
	'ny',
	'serie',
	'statistik',
	'om',
	'hjalp',
	'help',
	'www',
	'static',
	'favicon.ico',
	'robots.txt'
]);

export const isReservedSlug = (slug: string) => RESERVED_SLUGS.has(slug.toLowerCase());

export function slugify(name: string): string {
	return name
		.toLowerCase()
		.replace(/[åä]/g, 'a')
		.replace(/ö/g, 'o')
		.replace(/é/g, 'e')
		.normalize('NFKD')
		.replace(/[̀-ͯ]/g, '')
		.replace(/[^a-z0-9]+/g, '-')
		.replace(/^-+|-+$/g, '')
		.slice(0, 48)
		.replace(/-+$/g, '');
}
