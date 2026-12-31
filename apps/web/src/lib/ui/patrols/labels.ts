/** Shared Swedish labels and colours for the patrol/preparation pages. */

import { PATROL_STATUSES, type PatrolStatusValue } from '@scouttavling/domain';

export type PatrolStatus = PatrolStatusValue;

export const PATROL_STATUS_LABEL: Record<PatrolStatus, string> = {
	registered: 'Anmäld',
	active: 'På banan',
	/** Multi-day: done for the day (the day's finish station), not yet I mål. */
	camp: 'I läger',
	finished: 'I mål',
	resigned: 'Återbud'
};

export const STATUS_ORDER: readonly PatrolStatus[] = PATROL_STATUSES;

/** Counts: "3 Anmälda", "5 I mål". */
export const PATROL_STATUS_PLURAL: Record<PatrolStatus, string> = {
	registered: 'Anmälda',
	active: 'På banan',
	camp: 'I läger',
	finished: 'I mål',
	resigned: 'Återbud'
};

/** Filter buttons: "Ej startade", "På banan" … */
export const PATROL_STATUS_GROUP: Record<PatrolStatus, string> = { ...PATROL_STATUS_PLURAL, registered: 'Ej startade' };

/** Class colours live in #lib/brand/colors.ts (trackColors, needsOutline); layout data has `trackColors`. */

export interface PatrolFormData {
	name: string;
	number: string | number;
	trackId: string;
	troop: string;
	contactName: string;
	contactIsLeader: boolean;
	contactPhone: string;
	contactEmail: string;
	contactMemberNo: string;
	paid: boolean;
	status: PatrolStatus;
	members: { id?: string; firstName: string; lastName: string; troopText: string; isLeader: boolean }[];
}
