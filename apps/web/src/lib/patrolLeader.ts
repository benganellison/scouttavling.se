/** Who a patrol's members are and who leads them: the same rules in the browser (forms, import's review step) and on the server. */

interface Named {
	firstName: string;
	lastName: string;
}

export const fullName = (m: Named) => `${m.firstName} ${m.lastName}`.trim();

/** An empty row in a form's member list. */
export const blankMember = () => ({ firstName: '', lastName: '', isLeader: false });

/** The marked patrol leader's name in a form's member list, '' without one. */
export function leaderIn(members: readonly (Named & { isLeader: boolean })[]): string {
	const leader = members.find((m) => m.isLeader);
	return leader ? fullName(leader) : '';
}

const key = (name: string) => name.trim().replace(/\s+/g, ' ').toLowerCase();
export const sameName = (a: string, b: string) => key(a) === key(b);

/** The member called `name`. Undefined without a match, and when two are called that: then nobody knows who is meant. */
export function memberNamed<M extends Named>(name: string, members: readonly M[]): M | undefined {
	const hits = key(name) ? members.filter((m) => sameName(fullName(m), name)) : [];
	return hits.length === 1 ? hits[0] : undefined;
}

interface Wanted extends Named {
	id?: string;
	troopText?: string;
}
interface Stored extends Named {
	id?: string;
	troopText: string;
	isLeader: boolean;
}

/**
 * Which stored member each wanted one is (`old`, undefined for a new member), and the name they get.
 * The id decides first, since names change. Then the full name: another split of it ("Anna Maria" +
 * "Ek" against "Anna" + "Maria Ek", as an import guesses) is the same person, who keeps the stored
 * split. Of several with one name, the same split and kår go first, and then whoever leads the patrol.
 */
export function matchMembers<W extends Wanted, S extends Stored>(
	wanted: readonly W[],
	stored: readonly S[]
): { old: S | undefined; firstName: string; lastName: string }[] {
	const left = [...stored].sort((a, b) => Number(b.isLeader) - Number(a.isLeader));
	const found: (S | undefined)[] = wanted.map(() => undefined);
	const sameSplit = (w: W, s: S) => sameName(w.firstName, s.firstName) && sameName(w.lastName, s.lastName);
	const sameTroop = (w: W, s: S) => w.troopText === s.troopText;
	const rules: ((w: W, s: S) => boolean)[] = [
		(w, s) => !!w.id && w.id === s.id,
		(w, s) => sameSplit(w, s) && sameTroop(w, s),
		sameSplit,
		(w, s) => sameName(fullName(w), fullName(s)) && sameTroop(w, s),
		(w, s) => sameName(fullName(w), fullName(s))
	];
	for (const same of rules)
		for (const [i, w] of wanted.entries()) {
			const hit = found[i] ? -1 : left.findIndex((s) => same(w, s));
			if (hit >= 0) found[i] = left.splice(hit, 1)[0];
		}
	return wanted.map((w, i) => {
		const old = found[i];
		const { firstName, lastName } = old && w.id !== old.id && !sameSplit(w, old) ? old : w;
		return { old, firstName, lastName };
	});
}
