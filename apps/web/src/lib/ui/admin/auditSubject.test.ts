import { describe, expect, it } from 'vitest';
import { auditSubject } from './auditSubject.ts';

const about = (details: Record<string, unknown>, subjectName: string | null = null) => auditSubject({ subjectName, details });

describe('what a row of the audit log is about', () => {
	it('says how much was deleted for good', () => {
		expect(about({ patrolId: 'x', members: 1, scores: 0, reports: 2 })).toBe('1 medlem, 0 poäng, 2 rapporter');
		expect(about({ patrols: 1, removedPatrols: 2, removedMembers: 1 })).toBe('1 patrull, 2 borttagna patruller, 1 borttagen medlem');
	});

	it('leaves out what there was none of, and what older rows don’t say', () => {
		expect(about({ patrols: 6, removedPatrols: 0, removedMembers: 0 })).toBe('6 patruller');
		expect(about({ patrols: 6 })).toBe('6 patruller');
		expect(about({ patrolId: 'x', memberId: 'y' })).toBe('');
	});

	it('names the owning organisation before and after', () => {
		const owningOrganisation = { from: 'ingen', to: 'Påhittsby scoutkår' };
		expect(auditSubject({ subjectName: null, owningOrganisation, details: { from: null, to: {} } })).toBe('ingen → Påhittsby scoutkår');
	});

	it('says how much a renamed organisation took with it, and what closed competitions are called', () => {
		expect(about({ closed: 'keep', competitions: 2, series: 1 })).toBe('2 tävlingar, 1 serie, avslutade behöll det gamla namnet');
		expect(about({ closed: 'rename', competitions: 1, series: 0 })).toBe('1 tävling, även avslutade');
	});

	it('names people by their role', () => {
		expect(about({ from: 'organiser', to: 'owner' }, 'Kim Testsson')).toBe('Kim Testsson: arrangör → ägare');
		expect(about({ hours: 4 })).toBe('4 h som arrangör');
	});
});
