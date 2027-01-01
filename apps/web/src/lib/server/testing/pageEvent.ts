export type Fields = Record<string, string | File | (string | File)[]>;

export interface PageRequest {
	/** The competition's (or series') slug. */
	slug: string;
	/** Who is signed in (app_user.id), or null for somebody with a link. */
	userId: string | null;
	siteAdmin?: boolean;
	/** Makes it a POST with this form. A list is a field that is sent several times. */
	form?: Fields;
	/** More of the address's parameters, such as `{ nr: '101' }`. */
	params?: Record<string, string>;
	/** With its question mark. */
	search?: string;
	/** Runs just before the action reads the form. */
	beforeForm?: () => Promise<unknown>;
}

/** What SvelteKit gives a page's `load` and actions, as far as the pages use it. */
export function pageEvent({ slug, userId, siteAdmin = false, form, params, search = '', beforeForm }: PageRequest) {
	const url = new URL(`http://localhost/admin/${slug}${search}`);
	let body: FormData | undefined;
	if (form) {
		body = new FormData();
		for (const [name, value] of Object.entries(form)) for (const v of Array.isArray(value) ? value : [value]) body.append(name, v);
	}
	const request = new Request(url, body ? { method: 'POST', body } : {});
	if (beforeForm) {
		const read = request.formData.bind(request);
		request.formData = async () => {
			await beforeForm();
			return read();
		};
	}
	return {
		url,
		params: { slug, ...params },
		request,
		route: { id: null },
		locals: { user: userId && { id: userId, name: 'Påhittad', memberNo: '1', groups: [], csrf: '', siteAdmin } },
		depends: () => {},
		setHeaders: () => {},
		getClientAddress: () => '127.0.0.1'
		// eslint-disable-next-line @typescript-eslint/no-explicit-any -- one stand-in for every route's own event type
	} as any;
}
