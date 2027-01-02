import { counted } from '#lib/words.ts';

const roleWord = (r: unknown) => (r === 'owner' ? 'ägare' : r === 'organiser' ? 'arrangör' : null);

/** "2 patruller"; null when it isn't in the log row, and with `ifAny` also when there were none. */
function amount(n: unknown, one: string, many: string, ifAny = false): string | null {
	if (typeof n !== 'number' || (ifAny && !n)) return null;
	return counted(n, one, many);
}

/** What a row of the audit log is about, after its action: a person, two organisations, or how much. */
export function auditSubject(r: {
	subjectName: string | null;
	replacedName?: string | null;
	owningOrganisation?: { from: string; to: string } | null;
	details: Record<string, unknown>;
}): string {
	const d = r.details;
	if (r.owningOrganisation) return `${r.owningOrganisation.from} → ${r.owningOrganisation.to}`;
	const from = roleWord(d.from);
	const to = roleWord(d.to);
	if (r.replacedName && r.subjectName) return `${r.replacedName} → ${r.subjectName}`;
	if (r.subjectName && (from || to)) return `${r.subjectName}${from && to ? `: ${from} → ${to}` : to ? ` som ${to}` : from ? ` (${from})` : ''}`;
	if (r.subjectName) return r.subjectName;
	if (typeof d.hours === 'number') return `${d.hours} h som arrangör`;
	return [
		amount(d.patrols, 'patrull', 'patruller'),
		amount(d.removedPatrols, 'borttagen patrull', 'borttagna patruller', true),
		amount(d.removedMembers, 'borttagen medlem', 'borttagna medlemmar', true),
		amount(d.members, 'medlem', 'medlemmar'),
		amount(d.scores, 'poäng', 'poäng'),
		amount(d.reports, 'rapport', 'rapporter'),
		amount(d.competitions, 'tävling', 'tävlingar', true),
		amount(d.series, 'serie', 'serier', true),
		d.closed === 'keep' && 'avslutade behöll det gamla namnet',
		d.closed === 'rename' && 'även avslutade'
	]
		.filter(Boolean)
		.join(', ');
}
