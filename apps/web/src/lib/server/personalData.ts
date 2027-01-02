import { and, getTableColumns, getTableName, isNotNull, ne, or, sql, type SQL } from 'drizzle-orm';
import type { PgColumn, PgTable } from 'drizzle-orm/pg-core';
import * as schema from './db/schema.ts';
import type { ConflictIncoming } from './db/schema.ts';
import { patrolColumnsWithRemoved } from './contact.ts';
import type { Queryable, Tx } from './db/index.ts';

/**
 * The one list of what is personal in a competition, and how each item is removed. "Is any left?"
 * (personalDataLeft), removal (anonymise.ts), the site admin's overdue list (siteAdmin.ts) and the
 * export (personalDataExport.ts) are all worked out from it, so a new personal column is added here
 * once. personalData.test.ts fails while a column in the schema is missing from it.
 *
 * The decisions, with reasons, are in docs/architecture/05-series-and-archive.md §4: keep the two in sync.
 */

// ---------- the vocabulary ----------

/** How the export writes a value: as it is, or as what an id stands for (personalDataExport.ts). */
export type ReadAs = 'value' | 'json' | 'user' | 'account' | 'device' | 'patrol' | 'item' | 'station' | 'stations' | 'score' | 'message' | 'class';
/** `path`: where it goes in the exported row ("contact.name"); '' when it gives several keys of its own. */
export interface Exported {
	path: string;
	as: ReadAs;
	/** Read instead of the column, when what is stored there is not the whole answer. */
	read?: SQL;
}
/** A column that removal empties, or deletes with its row. */
interface Removed {
	/** Null: a secret, or nothing about a person. Never in the export. */
	exported: Exported | null;
	/** What an emptied column is set to, when not null, and when that has not been done yet. */
	empty?: { to: (c: PgColumn) => SQL; left: (c: PgColumn) => SQL };
}

const shown = (path: string, as: ReadAs = 'value'): Exported => ({ path, as });
/** Says something about a person: removed, and part of the export. */
const personal = (path: string, as?: ReadAs, empty?: Removed['empty']): Removed => ({ exported: shown(path, as), empty });
/** Link tokens and keys: removed, never exported. */
const secret = (): Removed => ({ exported: null });
/** Ids and counters that go with the rest, but say nothing about a person that the export doesn't say already. */
const internal = (): Removed => ({ exported: null });

/** A mark that is taken off. */
const setToFalse: Removed['empty'] = { to: () => sql`false`, left: (c) => sql`${c}` };
const emptyObject: Removed['empty'] = { to: () => sql`'{}'::jsonb`, left: (c) => sql`${c} <> '{}'::jsonb` };

/** JSON keys that may name or identify a person inside score_conflict.existing/incoming. */
// Typed against the stored shape, so a renamed key fails to compile; note/by/name are kept defensively.
const CONFLICT_PERSONAL_KEYS: readonly (keyof ConflictIncoming | 'note' | 'by' | 'name')[] = [
	'deviceName',
	'deviceId',
	'userId',
	'reason',
	'note',
	'by',
	'name'
];
const conflictKeys = sql.raw(`array[${CONFLICT_PERSONAL_KEYS.map((k) => `'${k}'`).join(',')}]`);
const withoutPersonalKeys: Removed['empty'] = { to: (c) => sql`${c} - ${conflictKeys}`, left: (c) => sql`${c} ?| ${conflictKeys}` };

export interface PersonalTable {
	table: PgTable;
	/** The table's rows in one competition. `comp` is the competition's id, or a column that holds it. */
	of: (comp: SQL) => SQL;
	/** `empty`: rows stay and `removes` is emptied. `delete`: rows go, or only those that match `only`. */
	how: 'empty' | 'delete';
	only?: SQL;
	/** With `empty`: these rows are deleted all the same, with everything that hangs on them. */
	butDeletes?: SQL;
	/** By property name in the schema. */
	removes: Record<string, Removed>;
	/** Stays, but is in the export so that a row can be understood. */
	context?: Record<string, Exported>;
	/** Stays, and is not in the export. */
	keeps?: readonly string[];
	/** The key in the export. Rows that stay are exported only while they hold something, except with `allRows`. */
	section?: string;
	allRows?: boolean;
	order?: PgColumn;
	/** The column with the patrol's id, for data about the patrol itself: counted per patrol. */
	countedPer?: PgColumn;
	/** Runs before the removal. */
	before?: (tx: Tx, competitionId: string) => Promise<unknown>;
	/** Set together with the removal. */
	alsoSet?: Record<string, unknown>;
}

type Column<T extends PgTable> = keyof T['_']['columns'] & string;
/** Checks the property names against the table. */
function list<T extends PgTable>(
	table: T,
	t: Omit<PersonalTable, 'table' | 'removes' | 'context' | 'keeps'> & {
		removes: Partial<Record<Column<T>, Removed>>;
		context?: Partial<Record<Column<T>, Exported>>;
		keeps?: readonly Column<T>[];
	}
): PersonalTable {
	return { table, ...t } as PersonalTable;
}

// ---------- the list ----------

const s = schema;
const inCompetition = (column: PgColumn) => (comp: SQL) => sql`${column} = ${comp}`;
const ofPatrols = (patrolId: PgColumn) => (comp: SQL) =>
	sql`${patrolId} in (select ${s.patrolWithRemoved.id} from ${s.patrolWithRemoved} where ${s.patrolWithRemoved.competitionId} = ${comp})`;

/** Patrol links: keep only "this hash belonged to that edition", so that an old link can say it is archived. */
const retireLinks = (tx: Tx, competitionId: string) =>
	tx.execute(sql`
		insert into ${s.retiredLink} (token_hash, competition_id, kind)
		select l.hash, p.competition_id, l.kind
		from ${s.patrolWithRemoved} p cross join lateral (values (p.manage_token_hash, 'manage'), (p.follow_token_hash, 'follow')) l (hash, kind)
		where p.competition_id = ${competitionId} and l.hash is not null
		on conflict do nothing`);

/** Retires the numbers of the patrols that are deleted (ADR-0016). */
const retireNumbers = (tx: Tx, competitionId: string) =>
	tx.execute(sql`
		insert into ${s.retiredPatrolNumber} (competition_id, number)
		select p.competition_id, p.number from ${s.patrolWithRemoved} p
		where p.competition_id = ${competitionId} and p.removed_at is not null
		on conflict do nothing`);

/** In the order of removal: what points at a row goes before the row. */
export const PERSONAL_DATA: readonly PersonalTable[] = [
	list(s.competition, {
		of: inCompetition(s.competition.id),
		how: 'empty',
		removes: { hqPhone: personal('hqPhone') },
		context: { name: shown('name'), slug: shown('slug'), ownerGroupName: shown('organiser'), anonymisedAt: shown('personalDataRemoved') },
		// `createdBy` is the owner. The texts are the organisers' own; registration stores no other free text.
		keeps: [
			'id',
			'ownerGroupKind',
			'ownerGroupNo',
			'multiDay',
			'startDate',
			'endDate',
			'location',
			'styleEnabled',
			'publicResults',
			'stationResultsLive',
			'feePerPatrol',
			'registrationOpen',
			'registrationOpensOn',
			'registrationClosesOn',
			'maxPatrols',
			'infoText',
			'confirmationText',
			'followEnabled',
			'followShowScores',
			'status',
			'backupMode',
			'accentColor',
			'coverFit',
			'patrolCodeKey',
			'seriesId',
			'editionYear',
			'archivePublic',
			'suspendedAt',
			'createdBy',
			'createdAt'
		],
		section: 'competition',
		allRows: true
	}),
	// Patrol names are team names, not personal names.
	list(s.patrolWithRemoved, {
		of: inCompetition(s.patrolWithRemoved.competitionId),
		how: 'empty',
		// Removed patrols are in no results: nothing of them needs to stay.
		butDeletes: isNotNull(s.patrolWithRemoved.removedAt),
		removes: {
			// The patrol leader's name when they are the contact.
			contactName: { exported: { ...shown('contact.name'), read: patrolColumnsWithRemoved.contactName } },
			contactIsLeader: personal('contact.isPatrolLeader', 'value', setToFalse),
			contactPhone: personal('contact.phone'),
			contactEmail: personal('contact.email'),
			contactMemberNo: personal('contact.memberNo'),
			manageTokenHash: secret(),
			followTokenHash: secret(),
			followTokenEnc: secret(),
			removedBy: personal('removed.by', 'user')
		},
		context: {
			number: shown('number'),
			name: shown('name'),
			troop: shown('troop'),
			trackId: shown('class', 'class'),
			status: shown('status'),
			paid: shown('paid'),
			paidAt: shown('paidAt'),
			createdAt: shown('registeredAt'),
			removedAt: shown('removed.at'),
			removedVia: shown('removed.via')
		},
		keeps: ['id', 'competitionId', 'startStationId', 'startLocked'],
		section: 'patrols',
		allRows: true,
		order: s.patrolWithRemoved.number,
		countedPer: s.patrolWithRemoved.id,
		before: async (tx, competitionId) => {
			await retireLinks(tx, competitionId);
			await retireNumbers(tx, competitionId);
		}
	}),
	list(s.memberWithRemoved, {
		of: ofPatrols(s.memberWithRemoved.patrolId),
		how: 'delete',
		removes: {
			id: internal(),
			patrolId: internal(),
			firstName: personal('firstName'),
			lastName: personal('lastName'),
			troopText: personal('troop'),
			isLeader: personal('patrolLeader'),
			removedAt: personal('removed.at'),
			removedBy: personal('removed.by', 'user'),
			removedVia: personal('removed.via')
		},
		// Inside its patrol in the export.
		section: 'members',
		countedPer: s.memberWithRemoved.patrolId
	}),
	list(s.statusEvent, {
		of: ofPatrols(s.statusEvent.patrolId),
		how: 'empty',
		removes: { deviceId: personal('volunteer', 'device'), userId: personal('by', 'user') },
		context: { patrolId: shown('patrol', 'patrol'), status: shown('status'), at: shown('at') },
		keeps: ['id'],
		section: 'statusChanges',
		order: s.statusEvent.at
	}),
	// Points and style stay; who and why goes. `decidedBy` is a role (HQ or a station lead), not who.
	list(s.score, {
		of: inCompetition(s.score.competitionId),
		how: 'empty',
		removes: { note: personal('comment'), userId: personal('by', 'user'), deviceId: personal('volunteer', 'device') },
		context: { patrolId: shown('patrol', 'patrol'), itemId: shown('', 'item'), points: shown('points'), stylePoints: shown('style'), scoredAt: shown('at') },
		keeps: ['id', 'competitionId', 'raw', 'state', 'version', 'origin', 'decision', 'decidedBy', 'updatedAt'],
		section: 'scores',
		order: s.score.updatedAt
	}),
	list(s.scoreRevision, {
		of: (comp) => sql`${s.scoreRevision.scoreId} in (select ${s.score.id} from ${s.score} where ${s.score.competitionId} = ${comp})`,
		how: 'empty',
		removes: { reason: personal('reason'), userId: personal('by', 'user'), deviceId: personal('volunteer', 'device'), commandId: internal() },
		context: { scoreId: shown('', 'score'), points: shown('points'), stylePoints: shown('style'), at: shown('at') },
		keeps: ['id', 'version', 'state', 'origin'],
		section: 'scoreHistory',
		order: s.scoreRevision.at
	}),
	list(s.scoreConflict, {
		of: inCompetition(s.scoreConflict.competitionId),
		how: 'empty',
		removes: {
			existing: personal('existing', 'json', withoutPersonalKeys),
			incoming: personal('incoming', 'json', withoutPersonalKeys),
			commandId: internal()
		},
		context: { patrolId: shown('patrol', 'patrol'), itemId: shown('', 'item'), kind: shown('kind'), createdAt: shown('at') },
		keeps: ['id', 'competitionId', 'status'],
		section: 'conflictAndQuarantineReports',
		order: s.scoreConflict.createdAt
	}),
	// Who reported what, with the comment. The score that counted is in `score`.
	list(s.report, {
		of: inCompetition(s.report.competitionId),
		how: 'delete',
		removes: {
			id: internal(),
			competitionId: internal(),
			patrolId: personal('patrol', 'patrol'),
			itemId: personal('', 'item'),
			deviceId: personal('volunteer', 'device'),
			points: personal('points'),
			stylePoints: personal('style'),
			raw: personal('entered', 'json'),
			note: personal('comment'),
			state: personal('state'),
			settled: internal(),
			rev: internal(),
			reportedAt: personal('reportedAt'),
			receivedAt: personal('receivedAt'),
			withdrawnAt: personal('withdrawnAt'),
			scoreKept: internal()
		},
		section: 'reports',
		order: s.report.receivedAt
	}),
	list(s.conflict, {
		of: inCompetition(s.conflict.competitionId),
		how: 'empty',
		removes: { resolvedBy: personal('decidedBy', 'user'), resolvedByDevice: personal('decidedByVolunteer', 'device') },
		context: { patrolId: shown('patrol', 'patrol'), stationId: shown('station', 'station'), createdAt: shown('at'), resolvedAt: shown('decidedAt') },
		keeps: ['id', 'competitionId', 'status'],
		section: 'conflicts',
		order: s.conflict.createdAt,
		// The reports it was about are gone.
		alsoSet: { status: 'resolved' }
	}),
	// The row stays, so that a command sent again is recognised, but not what it carried. The comment on
	// a report in quarantine is only here.
	list(s.command, {
		of: inCompetition(s.command.competitionId),
		how: 'empty',
		removes: {
			deviceId: personal('volunteer', 'device'),
			payload: personal('sent', 'json', emptyObject),
			resultDetail: personal('answer', 'json')
		},
		context: { type: shown('type'), result: shown('result'), receivedAt: shown('receivedAt') },
		keeps: ['id', 'competitionId', 'deviceSeq', 'clientAt'],
		section: 'commands',
		order: s.command.receivedAt
	}),
	list(s.messageRead, {
		of: (comp) => sql`${s.messageRead.messageId} in (select ${s.message.id} from ${s.message} where ${s.message.competitionId} = ${comp})`,
		how: 'delete',
		removes: { messageId: personal('message', 'message'), deviceId: personal('volunteer', 'device'), at: personal('readAt') },
		section: 'messageReads',
		order: s.messageRead.at
	}),
	list(s.message, {
		of: inCompetition(s.message.competitionId),
		how: 'delete',
		removes: {
			id: internal(),
			competitionId: internal(),
			title: personal('title'),
			body: personal('body'),
			important: internal(),
			audience: internal(),
			createdBy: personal('sentBy', 'user'),
			createdAt: personal('sentAt')
		},
		section: 'messages',
		order: s.message.createdAt
	}),
	// A volunteer's phone. Its grant is only valid with this row and its invite.
	list(s.device, {
		of: inCompetition(s.device.competitionId),
		how: 'delete',
		removes: {
			id: internal(),
			competitionId: internal(),
			inviteId: internal(),
			role: personal('role'),
			stationIds: personal('stations', 'stations'),
			displayName: personal('name'),
			isLead: personal('stationLead'),
			publicJwk: secret(),
			lastSeq: internal(),
			lastSeenAt: personal('lastSeenAt'),
			revokedAt: personal('disconnectedAt'),
			createdAt: personal('joinedAt')
		},
		section: 'volunteers',
		order: s.device.createdAt
	}),
	// A link to a station, not to a person: nothing to export.
	list(s.invite, {
		of: inCompetition(s.invite.competitionId),
		how: 'delete',
		removes: {
			id: internal(),
			competitionId: internal(),
			stationId: internal(),
			role: internal(),
			lead: internal(),
			secretHash: secret(),
			generation: internal(),
			secretEnc: secret(),
			revokedAt: internal(),
			createdAt: internal()
		}
	}),
	list(s.station, {
		of: inCompetition(s.station.competitionId),
		how: 'empty',
		removes: { contactName: personal('name'), contactPhone: personal('phone') },
		context: { name: shown('station') },
		keeps: ['id', 'competitionId', 'dayId', 'sort', 'customCode', 'allTracks', 'role', 'startable'],
		section: 'stationContacts',
		order: s.station.sort
	}),
	// Owners keep their access. They are in the export all the same.
	list(s.competitionMember, {
		of: inCompetition(s.competitionMember.competitionId),
		how: 'delete',
		only: ne(s.competitionMember.role, 'owner'),
		removes: { competitionId: internal(), userId: personal('', 'account'), role: personal('role') },
		section: 'organisers',
		allRows: true
	}),
	// The images are branding, not personal.
	list(s.asset, {
		of: inCompetition(s.asset.competitionId),
		how: 'empty',
		removes: { uploadedBy: personal('uploadedBy', 'user') },
		context: { kind: shown('kind'), createdAt: shown('at') },
		keeps: ['id', 'competitionId', 'seriesId', 'mime', 'size', 'width', 'height', 'sha256', 'data'],
		section: 'images',
		order: s.asset.createdAt
	})
];

/** Checks the property names against the table. */
const keep = <T extends PgTable>(table: T, ...keeps: Column<T>[]) => ({ table, keeps: keeps as readonly string[] });

/** Tables that removal leaves alone, column by column, so that a new column in one of them needs a decision too. */
const KEPT_TABLES = [
	// Organisers' own accounts: not per competition.
	keep(s.appUser, 'id', 'memberNo', 'name', 'email', 'phone', 'groups', 'suspendedAt', 'lastLoginAt', 'createdAt'),
	keep(s.session, 'idHash', 'userId', 'csrf', 'expiresAt', 'createdAt'),
	// The series lives on with its owners.
	keep(s.series, 'id', 'slug', 'name', 'ownerGroupKind', 'ownerGroupNo', 'ownerGroupName', 'accentColor', 'coverFit', 'classColors', 'createdBy', 'createdAt'),
	keep(s.seriesMember, 'seriesId', 'userId', 'role'),
	// The setup of the competition: nothing about people.
	keep(s.day, 'id', 'competitionId', 'date', 'name', 'prefix', 'sort'),
	keep(s.track, 'id', 'competitionId', 'name', 'sort', 'color'),
	keep(s.stationTrack, 'stationId', 'trackId'),
	keep(
		s.scoreItem,
		'id',
		'stationId',
		'sort',
		'name',
		'mode',
		'min',
		'max',
		'distinctValues',
		'countMultiplier',
		'styleEnabled',
		'styleMin',
		'styleMax',
		'countsForTiebreak'
	),
	// Kind and id of what changed, never who.
	keep(s.changeLog, 'seq', 'competitionId', 'kind', 'entityId', 'at'),
	keep(s.changeSeq, 'competitionId', 'last'),
	// What is left of a patrol link: enough to say that the competition is archived.
	keep(s.retiredLink, 'tokenHash', 'competitionId', 'kind', 'createdAt'),
	keep(s.retiredPatrolNumber, 'competitionId', 'number'),
	// Organisations outside Scoutnet, and the member numbers of those who represent them: they belong to no competition.
	keep(s.organisation, 'id', 'name', 'orgNo', 'stoppedAt', 'createdAt'),
	keep(s.organisationRepresentative, 'id', 'organisationId', 'memberNo', 'addedBy', 'addedAt'),
	// Operating the platform. The audit log must outlive what it is about; what it holds: docs/architecture/04 §10.3.
	keep(s.siteAdmin, 'userId', 'grantedAt', 'grantedBy', 'reason'),
	keep(s.siteAdminAccess, 'id', 'userId', 'competitionId', 'role', 'reason', 'grantedAt', 'expiresAt', 'endedAt'),
	keep(s.auditLog, 'id', 'at', 'actorUserId', 'actorKind', 'action', 'targetType', 'targetId', 'competitionId', 'seriesId', 'reason', 'details')
];

/** Columns ("table.column") that nobody has decided about. */
export function unclassifiedColumns(tables: readonly PgTable[]): string[] {
	const known = new Map<string, Set<string>>();
	for (const t of PERSONAL_DATA) known.set(getTableName(t.table), new Set([...Object.keys(t.removes), ...Object.keys(t.context ?? {}), ...(t.keeps ?? [])]));
	for (const t of KEPT_TABLES) known.set(getTableName(t.table), new Set(t.keeps));
	return tables.flatMap((table) =>
		Object.entries(getTableColumns(table))
			.filter(([key]) => !known.get(getTableName(table))?.has(key))
			.map(([, c]) => `${getTableName(table)}.${c.name}`)
	);
}

// ---------- what the list is used for ----------

const columnOf = (t: PersonalTable, key: string) => getTableColumns(t.table)[key] as PgColumn;

/** What the export reads from a table, by property name. */
export function exportOf(t: PersonalTable): Record<string, { column: PgColumn; exported: Exported }> {
	const removed = Object.entries(t.removes).flatMap(([key, r]) => (r.exported ? [[key, r.exported] as const] : []));
	return Object.fromEntries([...Object.entries(t.context ?? {}), ...removed].map(([key, exported]) => [key, { column: columnOf(t, key), exported }]));
}

export function exportedColumns(): PgColumn[] {
	return PERSONAL_DATA.flatMap((t) => Object.values(exportOf(t)).map((e) => e.column));
}

/** True for a row that removal has not been over yet. */
export function rowHoldsPersonalData(t: PersonalTable): SQL {
	if (t.how === 'delete') return t.only ?? sql`true`;
	return or(t.butDeletes, ...Object.keys(t.removes).map((key) => holds(t, key)))!;
}
const holds = (t: PersonalTable, key: string): SQL => t.removes[key].empty?.left(columnOf(t, key)) ?? sql`${columnOf(t, key)} is not null`;

/** True for a patrol with something on the list about its contact: the columns "contact…". */
export function patrolHoldsContact(): SQL {
	const patrols = PERSONAL_DATA.find((t) => t.table === s.patrolWithRemoved)!;
	const contact = Object.keys(patrols.removes).filter((key) => key.startsWith('contact'));
	return or(...contact.map((key) => holds(patrols, key)))!;
}

/**
 * "Is any left?" as SQL, for one competition (`comp` = its id) or inside a query over several
 * (`comp` = the column with the id). `patrols`: how many patrols still have contact details, links or
 * members, or are removed. `other`: whether there is anything else, such as volunteers, messages or station contacts.
 */
export function personalDataLeftSql(comp: SQL): { patrols: SQL; other: SQL } {
	const perPatrol = PERSONAL_DATA.filter((t) => t.countedPer);
	const rest = PERSONAL_DATA.filter((t) => !t.countedPer);
	const anyOf = perPatrol.map((t) => sql`select ${t.countedPer} from ${t.table} where ${t.of(comp)} and (${rowHoldsPersonalData(t)})`);
	const exists = rest.map((t) => sql`exists (select 1 from ${t.table} where ${t.of(comp)} and (${rowHoldsPersonalData(t)}))`);
	return {
		patrols: sql`(select count(*)::int from (${sql.join(anyOf, sql` union `)}) as patrols_left)`,
		other: sql`(${sql.join(exists, sql` or `)})`
	};
}

export interface PersonalDataLeft {
	/** Patrols with contact details, patrol links or members, and removed patrols whatever they have. */
	patrols: number;
	/** Anything else: volunteers, reports, messages, invites, contacts, notes, who did what. */
	other: boolean;
}

export async function personalDataLeftIn(q: Queryable, competitionId: string): Promise<PersonalDataLeft> {
	const left = personalDataLeftSql(sql`${competitionId}::uuid`);
	const [row] = await q.execute<{ patrols: number; other: boolean }>(sql`select ${left.patrols} as patrols, ${left.other} as other`);
	return { patrols: row.patrols, other: row.other };
}

/** Removes everything on the list. Only anonymiseCompetition() calls this: it checks, locks and logs. */
export async function removePersonalData(tx: Tx, competitionId: string): Promise<void> {
	// Conditions, not id lists: a big hajk has ~36 000 scores, more than a query may carry as parameters.
	const comp = sql`${competitionId}`;
	for (const t of PERSONAL_DATA) {
		await t.before?.(tx, competitionId);
		if (t.how === 'delete') {
			await tx.delete(t.table).where(and(t.of(comp), t.only));
			continue;
		}
		if (t.butDeletes) await tx.delete(t.table).where(and(t.of(comp), t.butDeletes));
		const emptied = Object.entries(t.removes).map(([key, r]) => [key, r.empty ? r.empty.to(columnOf(t, key)) : null]);
		await tx
			.update(t.table)
			.set({ ...Object.fromEntries(emptied), ...t.alsoSet })
			.where(t.of(comp));
	}
}
