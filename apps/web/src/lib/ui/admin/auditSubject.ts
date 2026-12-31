const roleWord = (r: unknown) => (r === 'owner' ? 'ägare' : r === 'organiser' ? 'arrangör' : null);

/** "2 patruller"; null when it isn't in the log row, and with `ifAny` also when there were none. */
function counted(n: unknown, one: string, many: string, ifAny = false): string | null {
	if (typeof n !== 'number' || (ifAny && !n)) return null;
	return `${n} ${n === 1 ? one : many}`;
}

/** What a row of the audit log is about, after its action: a person, or how much. */
export function auditSubject(r: { subjectName: string | null; replacedName?: string | null; details: Record<string, unknown> }): string {
	const d = r.details;
	const from = roleWord(d.from);
	const to = roleWord(d.to);
	if (r.replacedName && r.subjectName) return `${r.replacedName} → ${r.subjectName}`;
	if (r.subjectName && (from || to)) return `${r.subjectName}${from && to ? `: ${from} → ${to}` : to ? ` som ${to}` : from ? ` (${from})` : ''}`;
	if (r.subjectName) return r.subjectName;
	if (typeof d.hours === 'number') return `${d.hours} h som arrangör`;
	return [
		counted(d.patrols, 'patrull', 'patruller'),
		counted(d.removedPatrols, 'borttagen patrull', 'borttagna patruller', true),
		counted(d.removedMembers, 'borttagen medlem', 'borttagna medlemmar', true),
		counted(d.members, 'medlem', 'medlemmar'),
		counted(d.scores, 'poäng', 'poäng'),
		counted(d.reports, 'rapport', 'rapporter')
	]
		.filter(Boolean)
		.join(', ');
}
