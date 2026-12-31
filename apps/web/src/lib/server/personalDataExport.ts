import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import { db, schema, type Tx } from './db/index.ts';
import { PERSONAL_DATA, exportOf, rowHoldsPersonalData, type PersonalTable, type ReadAs } from './personalData.ts';

type Row = Record<string, unknown>;
/** What an id is written as. An unknown id (a phone or a user that is gone) stays as it is. */
type Names = Record<Exclude<ReadAs, 'value' | 'json' | 'stations'>, Map<string, unknown>>;

/** Never written, should a key ever turn up inside stored JSON. `prev` is a fingerprint of the phone's previous command. */
const SECRET_KEY = /token|secret|hash|jwk|jws|csrf|^prev$/i;

/** One key per section of the list, besides these. */
export interface PersonalDataFile {
	exported: string;
	competition: Row;
	patrols: (Row & { members: Row[] })[];
	[section: string]: unknown;
}

/**
 * Everything that removal would remove about people in a competition, as JSON (GDPR access requests, or
 * before "Ta bort personuppgifter"), with the owners. Worked out from the list in personalData.ts. Link
 * tokens and keys are never part of it. The caller checks who asks, and logs it.
 */
export async function personalDataExport(competitionId: string): Promise<PersonalDataFile> {
	return db.transaction(
		async (tx) => {
			const loaded: { table: PersonalTable; rows: Row[] }[] = [];
			for (const table of PERSONAL_DATA) if (table.section) loaded.push({ table, rows: await rowsOf(tx, table, competitionId) });
			const names = await loadNames(tx, competitionId, userIdsIn(loaded));
			const sections: Record<string, Row[]> = {};
			for (const { table, rows } of loaded) sections[table.section!] = rows.map((r) => write(table, r, names));
			// One competition, and each member inside its patrol.
			const { competition, patrols, members, ...rest } = sections;
			const patrolIds = (section: string) => loaded.find((l) => l.table.section === section)!.rows.map((r) => r._patrol);
			const patrolOfMember = patrolIds('members');
			const ofPatrol = Map.groupBy(members, (_, i) => patrolOfMember[i]);
			return {
				exported: new Date().toISOString(),
				competition: competition[0],
				patrols: patrolIds('patrols').map((id, i) => ({ ...patrols[i], members: ofPatrol.get(id) ?? [] })),
				...rest
			};
		},
		{ isolationLevel: 'repeatable read', accessMode: 'read only' }
	);
}

/** The exported columns of a table's rows, by property name, and the patrol's id in `_patrol` for data about the patrol itself. */
async function rowsOf(tx: Tx, t: PersonalTable, competitionId: string): Promise<Row[]> {
	const columns = Object.fromEntries(Object.entries(exportOf(t)).map(([key, e]) => [key, e.exported.read ?? e.column]));
	return tx
		.select({ ...columns, ...(t.countedPer ? { _patrol: t.countedPer } : {}) })
		.from(t.table)
		.where(and(t.of(sql`${competitionId}`), t.allRows ? undefined : rowHoldsPersonalData(t)))
		.orderBy(...(t.order ? [asc(t.order)] : []));
}

function write(t: PersonalTable, row: Row, names: Names): Row {
	const out: Row = {};
	for (const [key, { exported }] of Object.entries(exportOf(t))) {
		const value = readAs(exported.as, row[key], names);
		if (!exported.path) {
			Object.assign(out, value);
			continue;
		}
		const path = exported.path.split('.');
		const last = path.pop()!;
		let at = out;
		for (const p of path) at = (at[p] ??= {}) as Row;
		at[last] = value;
	}
	return out;
}

function readAs(as: ReadAs, value: unknown, names: Names): unknown {
	if (value === null || value === undefined) return null;
	if (as === 'value') return value;
	if (as === 'json') return readable(value, names);
	if (as === 'stations') return (value as string[]).map((id) => names.station.get(id) ?? id);
	return names[as].get(String(value)) ?? value;
}

/** Stored JSON with its ids replaced by what they stand for, and without anything that looks like a key. */
function readable(value: unknown, names: Names): unknown {
	if (Array.isArray(value)) return value.map((x) => readable(x, names));
	if (value === null || typeof value !== 'object') return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([key]) => !SECRET_KEY.test(key))
			.map(([key, x]) => {
				if (typeof x !== 'string') return [key, readable(x, names)];
				if (key === 'itemId') return [key, (names.item.get(x) as { item: string } | undefined)?.item ?? x];
				const kind = ({ patrolId: 'patrol', deviceId: 'device', userId: 'user' } as const)[key];
				return [key, (kind && names[kind].get(x)) ?? x];
			})
	);
}

/** The users that the rows mention. They need not be organisers of the competition any more. */
function userIdsIn(loaded: { table: PersonalTable; rows: Row[] }[]): string[] {
	const ids = new Set<string>();
	for (const { table, rows } of loaded)
		for (const [key, { exported }] of Object.entries(exportOf(table)))
			for (const r of rows) {
				const id = exported.as === 'user' || exported.as === 'account' ? r[key] : exported.as === 'json' ? (r[key] as Row | null)?.userId : null;
				if (typeof id === 'string') ids.add(id);
			}
	return [...ids];
}

async function loadNames(tx: Tx, competitionId: string, userIds: string[]): Promise<Names> {
	const s = schema;
	const patrols = await tx
		.select({ id: s.patrolWithRemoved.id, number: s.patrolWithRemoved.number })
		.from(s.patrolWithRemoved)
		.where(eq(s.patrolWithRemoved.competitionId, competitionId));
	const tracks = await tx.select({ id: s.track.id, name: s.track.name }).from(s.track).where(eq(s.track.competitionId, competitionId));
	const stations = await tx.select({ id: s.station.id, name: s.station.name }).from(s.station).where(eq(s.station.competitionId, competitionId));
	const items = await tx
		.select({ id: s.scoreItem.id, station: s.station.name, item: s.scoreItem.name })
		.from(s.scoreItem)
		.innerJoin(s.station, eq(s.station.id, s.scoreItem.stationId))
		.where(eq(s.station.competitionId, competitionId));
	const scores = await tx
		.select({ id: s.score.id, patrolId: s.score.patrolId, itemId: s.score.itemId })
		.from(s.score)
		.where(eq(s.score.competitionId, competitionId));
	const devices = await tx.select({ id: s.device.id, name: s.device.displayName }).from(s.device).where(eq(s.device.competitionId, competitionId));
	const messages = await tx.select({ id: s.message.id, title: s.message.title }).from(s.message).where(eq(s.message.competitionId, competitionId));
	const users = userIds.length
		? await tx
				.select({ id: s.appUser.id, name: s.appUser.name, memberNo: s.appUser.memberNo, email: s.appUser.email })
				.from(s.appUser)
				.where(inArray(s.appUser.id, userIds))
		: [];

	const patrol = new Map(patrols.map((p) => [p.id, p.number]));
	const item = new Map(items.map(({ id, ...i }) => [id, i]));
	return {
		patrol,
		item,
		class: new Map(tracks.map((t) => [t.id, t.name])),
		station: new Map(stations.map((x) => [x.id, x.name])),
		score: new Map(scores.map((x) => [x.id, { patrol: patrol.get(x.patrolId), ...item.get(x.itemId) }])),
		device: new Map(devices.map((d) => [d.id, d.name])),
		message: new Map(messages.map((m) => [m.id, m.title])),
		user: new Map(users.map((u) => [u.id, u.name])),
		account: new Map(users.map(({ id, ...u }) => [id, u]))
	};
}
