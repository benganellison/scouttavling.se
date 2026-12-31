/** Names of a patrol's members, compared the same way in the browser (import's review step) and on the server. */

interface Named {
	firstName: string;
	lastName: string;
}

export const fullName = (m: Named) => `${m.firstName} ${m.lastName}`.trim();

const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
export const sameName = (a: string, b: string) => key(a) === key(b);

/** The member called `name`. Undefined without a match, and when two are called that: then nobody knows who is meant. */
export function memberNamed<M extends Named>(name: string, members: readonly M[]): M | undefined {
	const hits = key(name) ? members.filter((m) => sameName(fullName(m), name)) : [];
	return hits.length === 1 ? hits[0] : undefined;
}
