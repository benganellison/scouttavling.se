/**
 * Integration test against the real dev/CI database: rank → "Ta bort personuppgifter" → rank,
 * the results must be deep-equal, and no personal data may remain in any affected table. The check, the
 * site admin's overdue list and the export are held to the same data, as a whole and one item at a time.
 * Skipped when no database is reachable (the plain unit-test CI job has none; the UAT job runs it).
 * All data is invented and removed afterwards.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost' }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('anonymiseCompetition (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { withoutAccount } = await import('./right.ts');
	const { anonymiseCompetition, personalDataLeft, archivedLinkTarget } = await import('./anonymise.ts');
	const { personalDataExport } = await import('./personalDataExport.ts');
	const { personalDataOverdue } = await import('./siteAdmin.ts');
	const { setNote } = await import('./testing/reports.ts');
	const { computeResults, loadResultsInput } = await import('./results.ts');
	const { and, eq, inArray } = await import('drizzle-orm');
	const { createHash, randomBytes } = await import('node:crypto');
	const sha = (t: string) => createHash('sha256').update(t).digest('base64url');
	const slug = `anon-test-${randomBytes(4).toString('hex')}`;
	const manageToken = randomBytes(16).toString('base64url');
	const followToken = randomBytes(16).toString('base64url');
	let compId = '';
	const userIds: string[] = [];
	const compIds: string[] = [];
	const overdue = async (of: string) => (await personalDataOverdue()).find((r) => r.slug === of);
	const logged = (competitionId: string) =>
		db
			.select()
			.from(schema.auditLog)
			.where(and(eq(schema.auditLog.competitionId, competitionId), eq(schema.auditLog.action, 'competition.anonymise')));

	afterAll(async () => {
		if (compId) compIds.push(compId);
		if (compIds.length) await db.delete(schema.competition).where(inArray(schema.competition.id, compIds));
		if (userIds.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, userIds));
	});

	it('keeps the ranking identical and leaves no personal data', async () => {
		const [owner, helper] = await db
			.insert(schema.appUser)
			.values([
				{ memberNo: `t-${slug}-1`, name: 'Ägare Påhittad' },
				{ memberNo: `t-${slug}-2`, name: 'Hjälpare Påhittad' }
			])
			.returning();
		userIds.push(owner.id, helper.id);
		const [comp] = await db
			.insert(schema.competition)
			.values({
				slug,
				name: 'Testtävling',
				startDate: '2026-05-16',
				endDate: '2026-05-16',
				status: 'closed',
				patrolCodeKey: 'k',
				hqPhone: '070-1',
				publicResults: true
			})
			.returning();
		compId = comp.id;
		await db.insert(schema.competitionMember).values([
			{ competitionId: comp.id, userId: owner.id, role: 'owner' },
			{ competitionId: comp.id, userId: helper.id, role: 'organiser' },
			{ competitionId: comp.id, userId: helper.id, role: 'hq' }
		]);
		const tracks = await db
			.insert(schema.track)
			.values([
				{ competitionId: comp.id, name: 'A', sort: 1 },
				{ competitionId: comp.id, name: 'B', sort: 2 }
			])
			.returning();
		const stations = await db
			.insert(schema.station)
			.values([1, 2, 3].map((i) => ({ competitionId: comp.id, sort: i, name: `K${i}`, contactName: 'Kontrollansvarig Påhittad', contactPhone: '070-2' })))
			.returning();
		const items = await db
			.insert(schema.scoreItem)
			.values(stations.map((s) => ({ stationId: s.id, sort: 1, name: s.name, mode: 'RANGE' as const, min: 0, max: 20 })))
			.returning();
		const patrols = await db
			.insert(schema.patrolWithRemoved)
			.values(
				[1, 2, 3, 4, 5, 6].map((n) => ({
					competitionId: comp.id,
					number: 100 + n,
					name: `Patrull ${n}`,
					troop: 'Testkåren',
					trackId: tracks[n % 2].id,
					status: 'finished' as const,
					// Patrol 2's contact is its patrol leader.
					contactName: n === 2 ? null : 'Förälder Påhittad',
					contactIsLeader: n === 2,
					contactEmail: 'p@example.org',
					contactPhone: '070-3',
					contactMemberNo: '123',
					manageTokenHash: n === 1 ? sha(manageToken) : null,
					followTokenHash: n === 1 ? sha(followToken) : null,
					followTokenEnc: n === 1 ? 'enc' : null
				}))
			)
			.returning();
		await db
			.insert(schema.memberWithRemoved)
			.values(patrols.flatMap((p) => [{ patrolId: p.id, firstName: 'Scout', lastName: 'Påhittad', troopText: 'Testkåren' }]));
		await db.insert(schema.memberWithRemoved).values({ patrolId: patrols[1].id, firstName: 'Ledande', lastName: 'Påhittad', isLeader: true });
		const [invite] = await db
			.insert(schema.invite)
			.values({ competitionId: comp.id, role: 'station_volunteer', stationId: stations[0].id, secretHash: sha(slug) })
			.returning();
		const [device] = await db
			.insert(schema.device)
			.values({
				competitionId: comp.id,
				inviteId: invite.id,
				role: 'station_volunteer',
				stationIds: [stations[0].id],
				displayName: 'Volontär Påhittad',
				isLead: true,
				publicJwk: { kty: 'EC' }
			})
			.returning();
		// Scores with a tie (patrol 2 and 4) and a style-decided pair.
		const pts: Record<number, [number, number][]> = {
			1: [
				[18, 4],
				[15, 3],
				[12, 2]
			],
			2: [
				[10, 2],
				[10, 2],
				[10, 2]
			],
			3: [
				[20, 5],
				[19, 5],
				[2, 0]
			],
			4: [
				[10, 2],
				[10, 2],
				[10, 2]
			],
			5: [
				[14, 1],
				[14, 1],
				[14, 1]
			],
			6: [
				[13, 5],
				[13, 5],
				[13, 5]
			]
		};
		for (const [i, p] of patrols.entries()) {
			for (const [j, [v, st]] of pts[i + 1].entries()) {
				const [sc] = await db
					.insert(schema.score)
					.values({
						competitionId: comp.id,
						patrolId: p.id,
						itemId: items[j].id,
						points: v,
						stylePoints: st,
						raw: { value: v, style: st },
						origin: 'device',
						deviceId: device.id,
						userId: helper.id,
						note: 'Rättad av Hjälpare Påhittad'
					})
					.returning();
				await db.insert(schema.scoreRevision).values({
					scoreId: sc.id,
					version: 1,
					points: v,
					stylePoints: st,
					state: 'active',
					origin: 'device',
					deviceId: device.id,
					userId: helper.id,
					commandId: crypto.randomUUID(),
					reason: 'Enligt Hjälpare Påhittad'
				});
			}
			await db.insert(schema.statusEvent).values({ patrolId: p.id, status: 'finished', deviceId: device.id, userId: helper.id });
		}
		// A volunteer's comment, sent the way a phone does: on the report, and in the command that brought it.
		const comment = 'Hanna Påhittad mådde dåligt';
		await db.insert(schema.report).values({
			competitionId: comp.id,
			patrolId: patrols[0].id,
			itemId: items[0].id,
			deviceId: device.id,
			points: 18,
			raw: { value: 18, style: null },
			note: 'Enligt Volontär Påhittad',
			reportedAt: new Date()
		});
		await setNote({ competitionId: comp.id, patrolId: patrols[0].id, itemId: items[0].id, deviceId: device.id, note: comment });
		expect((await db.select().from(schema.report).where(eq(schema.report.competitionId, comp.id)))[0].note).toBe(comment);
		await db.insert(schema.command).values({
			id: crypto.randomUUID(),
			competitionId: comp.id,
			deviceId: device.id,
			type: 'SetNote',
			payload: { type: 'SetNote', payload: { patrolId: patrols[0].id, itemId: items[0].id, note: comment } },
			result: 'accepted'
		});
		await db.insert(schema.conflict).values({
			competitionId: comp.id,
			patrolId: patrols[0].id,
			stationId: stations[0].id,
			status: 'resolved',
			resolvedBy: helper.id,
			resolvedByDevice: device.id
		});
		// A station lead's correction: the score and its history have the lead's phone, and the request is in the ledger.
		await db.insert(schema.command).values({
			id: crypto.randomUUID(),
			competitionId: comp.id,
			deviceId: device.id,
			type: 'Correct',
			payload: { type: 'Correct', deviceId: device.id, patrolId: patrols[0].id },
			result: 'accepted',
			resultDetail: { message: 'Poängen är rättad.' }
		});
		await db.update(schema.score).set({ origin: 'admin', decision: 'hand', decidedBy: 'lead' }).where(eq(schema.score.patrolId, patrols[1].id));
		await db.insert(schema.scoreConflict).values({
			competitionId: comp.id,
			patrolId: patrols[0].id,
			itemId: items[0].id,
			existing: { points: 18 },
			incoming: { points: 17, deviceName: 'Volontär Påhittad', deviceId: device.id, reason: 'Ångrat av Volontär Påhittad' },
			commandId: crypto.randomUUID()
		});
		await db.insert(schema.command).values({
			id: crypto.randomUUID(),
			competitionId: comp.id,
			deviceId: device.id,
			type: 'RecordScore',
			payload: { note: 'Volontär Påhittad' },
			result: 'accepted',
			resultDetail: { by: 'Volontär Påhittad' }
		});
		const [msg] = await db
			.insert(schema.message)
			.values({ competitionId: comp.id, title: 'Hej', body: 'Ring Hjälpare Påhittad', createdBy: helper.id })
			.returning();
		await db.insert(schema.messageRead).values({ messageId: msg.id, deviceId: device.id });
		await db.insert(schema.asset).values({
			competitionId: comp.id,
			kind: 'cover',
			mime: 'image/png',
			size: 1,
			width: 1,
			height: 1,
			sha256: 'x',
			data: new Uint8Array([1]),
			uploadedBy: helper.id
		});

		expect(await personalDataLeft(comp.id)).toEqual({ patrols: 6, other: true });
		expect(await overdue(slug)).toMatchObject({ patrols: 6, owners: 'Ägare Påhittad' });
		const file = JSON.stringify(await personalDataExport(comp.id));
		for (const said of [
			'Scout',
			'"contact":{"name":"Ledande Påhittad"',
			'p@example.org',
			'070-1',
			'070-2',
			'070-3',
			'Volontär Påhittad',
			'Hjälpare Påhittad',
			comment,
			'Ångrat av',
			'Poängen är rättad.'
		])
			expect(file).toContain(said);
		for (const hidden of [manageToken, followToken, sha(manageToken), sha(followToken), sha(slug), '"enc"', 'publicJwk', 'kty'])
			expect(file).not.toContain(hidden);
		const before = computeResults(await loadResultsInput(comp));
		expect(before.flatMap((t) => t.rows).some((r) => r.tied)).toBe(true);

		await anonymiseCompetition(withoutAccount(comp.id), { kind: 'user', userId: owner.id });

		const after = computeResults(await loadResultsInput(comp));
		expect(after).toEqual(before);
		expect(await personalDataLeft(comp.id)).toEqual({ patrols: 0, other: false });
		expect(await overdue(slug)).toBeUndefined();
		expect(await logged(comp.id)).toMatchObject([{ actorUserId: owner.id, details: { patrols: 6 } }]);

		// Every affected table, queried directly.
		const pids = patrols.map((p) => p.id);
		const ps = await db.select().from(schema.patrol).where(eq(schema.patrol.competitionId, comp.id));
		for (const p of ps) {
			expect([p.contactName, p.contactEmail, p.contactPhone, p.contactMemberNo, p.manageTokenHash, p.followTokenHash, p.followTokenEnc]).toEqual([
				null,
				null,
				null,
				null,
				null,
				null,
				null
			]);
			expect(p.contactIsLeader).toBe(false);
			expect(p.name).toMatch(/^Patrull \d$/);
			expect(p.troop).toBe('Testkåren');
		}
		expect(await db.select().from(schema.member).where(inArray(schema.member.patrolId, pids))).toEqual([]);
		expect(await db.select().from(schema.device).where(eq(schema.device.competitionId, comp.id))).toEqual([]);
		expect(await db.select().from(schema.invite).where(eq(schema.invite.competitionId, comp.id))).toEqual([]);
		expect(await db.select().from(schema.message).where(eq(schema.message.competitionId, comp.id))).toEqual([]);
		expect(await db.select().from(schema.messageRead).where(eq(schema.messageRead.messageId, msg.id))).toEqual([]);
		const scores = await db.select().from(schema.score).where(eq(schema.score.competitionId, comp.id));
		expect(scores).toHaveLength(18);
		expect(scores.every((s) => s.note === null && s.userId === null && s.deviceId === null)).toBe(true);
		const revs = await db
			.select()
			.from(schema.scoreRevision)
			.where(
				inArray(
					schema.scoreRevision.scoreId,
					scores.map((s) => s.id)
				)
			);
		expect(revs.every((r) => r.reason === null && r.userId === null && r.deviceId === null && r.commandId === null)).toBe(true);
		const [conflict] = await db.select().from(schema.scoreConflict).where(eq(schema.scoreConflict.competitionId, comp.id));
		expect(conflict.incoming).toEqual({ points: 17 });
		expect(conflict.commandId).toBeNull();
		expect(await db.select().from(schema.report).where(eq(schema.report.competitionId, comp.id))).toEqual([]);
		const [decided] = await db.select().from(schema.conflict).where(eq(schema.conflict.competitionId, comp.id));
		expect([decided.resolvedBy, decided.resolvedByDevice]).toEqual([null, null]);
		const events = await db.select().from(schema.statusEvent).where(inArray(schema.statusEvent.patrolId, pids));
		expect(events.every((e) => e.deviceId === null && e.userId === null)).toBe(true);
		const cmd = await db.select().from(schema.command).where(eq(schema.command.competitionId, comp.id));
		expect(cmd.map((c) => [c.payload, c.resultDetail, c.deviceId])).toEqual([
			[{}, null, null],
			[{}, null, null],
			[{}, null, null]
		]);
		const members = await db.select().from(schema.competitionMember).where(eq(schema.competitionMember.competitionId, comp.id));
		expect(members).toEqual([{ competitionId: comp.id, userId: owner.id, role: 'owner' }]);
		const sts = await db.select().from(schema.station).where(eq(schema.station.competitionId, comp.id));
		expect(sts.every((s) => s.contactName === null && s.contactPhone === null)).toBe(true);
		const [asset] = await db.select().from(schema.asset).where(eq(schema.asset.competitionId, comp.id));
		expect(asset.uploadedBy).toBeNull();
		const [c] = await db.select().from(schema.competition).where(eq(schema.competition.id, comp.id));
		expect(c.anonymisedAt).toBeInstanceOf(Date);
		expect(c.hqPhone).toBeNull();
		// No text column of the edition still holds an invented name.
		const dump = JSON.stringify({ ps, scores, revs, conflict, cmd, sts, events });
		expect(dump).not.toMatch(/Påhittad|example\.org/);
		// The export has only the owner left, who keeps the account.
		const { organisers, ...rest } = await personalDataExport(comp.id);
		expect(organisers).toMatchObject([{ name: 'Ägare Påhittad', role: 'owner' }]);
		expect(JSON.stringify(rest)).not.toMatch(/Påhittad|example\.org|070-/);
		// Old links now point to the archived page.
		expect(await archivedLinkTarget(manageToken)).toBe(`/arkiverad/${slug}`);
		expect(await archivedLinkTarget(followToken)).toBe(`/arkiverad/${slug}`);
	});

	it('refuses an edition that is not closed', async () => {
		await db.update(schema.competition).set({ status: 'live' }).where(eq(schema.competition.id, compId));
		await expect(anonymiseCompetition(withoutAccount(compId), { kind: 'user', userId: userIds[0] })).rejects.toThrow(/avslutad/);
	});

	// ---------- one item at a time ----------

	/** A competition that ended long ago with a station, an item, a patrol and a score, and nothing personal but its owner. */
	async function bare() {
		const mark = randomBytes(4).toString('hex');
		const [comp] = await db
			.insert(schema.competition)
			.values({
				slug: `anon-bare-${mark}`,
				name: 'Bar tävling',
				startDate: '2026-05-16',
				endDate: '2026-05-16',
				status: 'closed',
				patrolCodeKey: `key-${mark}`
			})
			.returning();
		compIds.push(comp.id);
		const [owner, helper] = await db
			.insert(schema.appUser)
			.values([
				{ memberNo: `t-${mark}-1`, name: 'Ägare Påhittad' },
				{ memberNo: `t-${mark}-2`, name: 'Hjälpare Påhittad' }
			])
			.returning();
		userIds.push(owner.id, helper.id);
		await db.insert(schema.competitionMember).values({ competitionId: comp.id, userId: owner.id, role: 'owner' });
		const [station] = await db.insert(schema.station).values({ competitionId: comp.id, sort: 1, name: 'Knopar' }).returning();
		const [item] = await db.insert(schema.scoreItem).values({ stationId: station.id, sort: 1, name: 'Råbandsknop', mode: 'RANGE' }).returning();
		const [patrol] = await db.insert(schema.patrolWithRemoved).values({ competitionId: comp.id, number: 101, name: 'Lommarna' }).returning();
		const [score] = await db
			.insert(schema.score)
			.values({ competitionId: comp.id, patrolId: patrol.id, itemId: item.id, points: 7, raw: { value: 7, style: null }, origin: 'admin' })
			.returning();
		const invite = async () =>
			(
				await db
					.insert(schema.invite)
					.values({ competitionId: comp.id, role: 'station_volunteer', stationId: station.id, secretHash: `hash-${mark}`, secretEnc: `enc-${mark}` })
					.returning()
			)[0];
		return { comp, owner, helper, station, item, patrol, score, invite, mark, actor: { kind: 'user' as const, userId: owner.id } };
	}
	type Bare = Awaited<ReturnType<typeof bare>>;
	const device = async (b: Bare) =>
		(
			await db
				.insert(schema.device)
				.values({
					competitionId: b.comp.id,
					inviteId: (await b.invite()).id,
					role: 'station_volunteer',
					stationIds: [b.station.id],
					displayName: 'Volontär Påhittad',
					publicJwk: { kty: 'EC', x: `jwk-${b.mark}` }
				})
				.returning()
		)[0];

	/** What the spec says the check covers: how to add it, how many patrols it counts for, and what the export then says. */
	const ITEMS: Record<string, { add: (b: Bare) => Promise<unknown>; patrols?: number; exported: unknown }> = {
		"a contact's name": {
			add: (b) => db.update(schema.patrolWithRemoved).set({ contactName: 'Förälder Påhittad' }).where(eq(schema.patrolWithRemoved.id, b.patrol.id)),
			patrols: 1,
			exported: { patrols: [{ number: 101, contact: { name: 'Förälder Påhittad' } }] }
		},
		"a contact's member number": {
			add: (b) => db.update(schema.patrolWithRemoved).set({ contactMemberNo: '4711' }).where(eq(schema.patrolWithRemoved.id, b.patrol.id)),
			patrols: 1,
			exported: { patrols: [{ contact: { memberNo: '4711' } }] }
		},
		'an encrypted follow link': {
			add: (b) =>
				db
					.update(schema.patrolWithRemoved)
					.set({ followTokenEnc: `enc-${b.mark}` })
					.where(eq(schema.patrolWithRemoved.id, b.patrol.id)),
			patrols: 1,
			exported: {}
		},
		'a member': {
			add: (b) => db.insert(schema.memberWithRemoved).values({ patrolId: b.patrol.id, firstName: 'Scout', lastName: 'Påhittad' }),
			patrols: 1,
			exported: { patrols: [{ members: [{ firstName: 'Scout', lastName: 'Påhittad', troop: '' }] }] }
		},
		'a patrol leader who is the contact': {
			add: async (b) => {
				await db.insert(schema.memberWithRemoved).values({ patrolId: b.patrol.id, firstName: 'Alva', lastName: 'Påhittad', isLeader: true });
				await db.update(schema.patrolWithRemoved).set({ contactIsLeader: true }).where(eq(schema.patrolWithRemoved.id, b.patrol.id));
			},
			patrols: 1,
			exported: { patrols: [{ contact: { name: 'Alva Påhittad', isPatrolLeader: true }, members: [{ firstName: 'Alva', patrolLeader: true }] }] }
		},
		'that the contact is the patrol leader': {
			add: (b) => db.update(schema.patrolWithRemoved).set({ contactIsLeader: true }).where(eq(schema.patrolWithRemoved.id, b.patrol.id)),
			patrols: 1,
			exported: { patrols: [{ contact: { name: null, isPatrolLeader: true } }] }
		},
		'a removed member': {
			add: (b) =>
				db
					.insert(schema.memberWithRemoved)
					.values({ patrolId: b.patrol.id, firstName: 'Scout', lastName: 'Påhittad', removedAt: new Date(), removedBy: b.helper.id, removedVia: 'organiser' }),
			patrols: 1,
			exported: { patrols: [{ members: [{ firstName: 'Scout', removed: { by: 'Hjälpare Påhittad', via: 'organiser' } }] }] }
		},
		'the contact, members and links of a removed patrol': {
			add: async (b) => {
				await db.insert(schema.memberWithRemoved).values({ patrolId: b.patrol.id, firstName: 'Alva', lastName: 'Påhittad', isLeader: true });
				await db
					.update(schema.patrolWithRemoved)
					.set({ contactIsLeader: true, contactPhone: '070-3', manageTokenHash: `hash-${b.mark}`, removedAt: new Date(), removedVia: 'organiser' })
					.where(eq(schema.patrolWithRemoved.id, b.patrol.id));
			},
			patrols: 1,
			exported: {
				patrols: [{ number: 101, contact: { name: 'Alva Påhittad', phone: '070-3' }, members: [{ firstName: 'Alva' }], removed: { via: 'organiser' } }]
			}
		},
		"a volunteer's phone": { add: device, exported: { volunteers: [{ name: 'Volontär Påhittad', stations: ['Knopar'], stationLead: false }] } },
		"a volunteer's report with a comment": {
			add: async (b) =>
				db.insert(schema.report).values({
					competitionId: b.comp.id,
					patrolId: b.patrol.id,
					itemId: b.item.id,
					deviceId: (await device(b)).id,
					points: 7,
					raw: { value: 7, style: null },
					note: 'Hanna Påhittad mådde dåligt',
					reportedAt: new Date()
				}),
			exported: {
				reports: [{ patrol: 101, station: 'Knopar', item: 'Råbandsknop', volunteer: 'Volontär Påhittad', points: 7, comment: 'Hanna Påhittad mådde dåligt' }]
			}
		},
		'a message': {
			add: (b) => db.insert(schema.message).values({ competitionId: b.comp.id, title: 'Hej', body: 'Ring Hjälpare', createdBy: b.helper.id }),
			exported: { messages: [{ title: 'Hej', body: 'Ring Hjälpare', sentBy: 'Hjälpare Påhittad' }] }
		},
		'a message that was read': {
			add: async (b) => {
				const [m] = await db.insert(schema.message).values({ competitionId: b.comp.id, title: 'Hej', body: 'Regn' }).returning();
				await db.insert(schema.messageRead).values({ messageId: m.id, deviceId: (await device(b)).id });
			},
			exported: { messageReads: [{ message: 'Hej', volunteer: 'Volontär Påhittad' }] }
		},
		'an invite': { add: (b) => b.invite(), exported: {} },
		'a station contact': {
			add: (b) => db.update(schema.station).set({ contactPhone: '070-2' }).where(eq(schema.station.id, b.station.id)),
			exported: { stationContacts: [{ station: 'Knopar', name: null, phone: '070-2' }] }
		},
		'the HQ phone': {
			add: (b) => db.update(schema.competition).set({ hqPhone: '070-1' }).where(eq(schema.competition.id, b.comp.id)),
			exported: { competition: { hqPhone: '070-1' } }
		},
		'a note on a score': {
			add: (b) => db.update(schema.score).set({ note: 'Rättad av Hjälpare' }).where(eq(schema.score.id, b.score.id)),
			exported: { scores: [{ patrol: 101, item: 'Råbandsknop', points: 7, comment: 'Rättad av Hjälpare' }] }
		},
		'a reason and a name in the history': {
			add: (b) =>
				db.insert(schema.scoreRevision).values({
					scoreId: b.score.id,
					version: 1,
					points: 7,
					stylePoints: 0,
					state: 'active',
					origin: 'admin',
					userId: b.helper.id,
					reason: 'Enligt Hjälpare'
				}),
			exported: { scoreHistory: [{ patrol: 101, station: 'Knopar', by: 'Hjälpare Påhittad', reason: 'Enligt Hjälpare' }] }
		},
		'a name in a parked report': {
			add: (b) =>
				db.insert(schema.scoreConflict).values({
					competitionId: b.comp.id,
					patrolId: b.patrol.id,
					itemId: b.item.id,
					existing: {},
					incoming: { points: 6, deviceName: 'Volontär Påhittad' },
					kind: 'quarantine'
				}),
			exported: { conflictAndQuarantineReports: [{ patrol: 101, incoming: { points: 6, deviceName: 'Volontär Påhittad' } }] }
		},
		'who decided a conflict': {
			add: (b) =>
				db
					.insert(schema.conflict)
					.values({ competitionId: b.comp.id, patrolId: b.patrol.id, stationId: b.station.id, status: 'resolved', resolvedBy: b.helper.id }),
			exported: { conflicts: [{ patrol: 101, station: 'Knopar', decidedBy: 'Hjälpare Påhittad' }] }
		},
		'who changed a status': {
			add: (b) => db.insert(schema.statusEvent).values({ patrolId: b.patrol.id, status: 'active', userId: b.helper.id }),
			exported: { statusChanges: [{ patrol: 101, status: 'active', by: 'Hjälpare Påhittad' }] }
		},
		// Quarantine parks no comment: it is only in what the phone sent.
		'a comment in quarantine': {
			add: (b) =>
				db.insert(schema.command).values({
					id: crypto.randomUUID(),
					competitionId: b.comp.id,
					type: 'SetNote',
					payload: { type: 'SetNote', prev: `prev-${b.mark}`, payload: { patrolId: b.patrol.id, itemId: b.item.id, note: 'Elsa Påhittad grät' } },
					result: 'quarantined'
				}),
			exported: { commands: [{ type: 'SetNote', result: 'quarantined', sent: { payload: { patrolId: 101, note: 'Elsa Påhittad grät' } } }] }
		},
		'another organiser': {
			add: (b) => db.insert(schema.competitionMember).values({ competitionId: b.comp.id, userId: b.helper.id, role: 'organiser' }),
			exported: { organisers: expect.arrayContaining([expect.objectContaining({ name: 'Hjälpare Påhittad', role: 'organiser' })]) }
		},
		'who uploaded an image': {
			add: (b) =>
				db.insert(schema.asset).values({
					competitionId: b.comp.id,
					kind: 'cover',
					mime: 'image/png',
					size: 1,
					width: 1,
					height: 1,
					sha256: `sha-${b.mark}`,
					data: new Uint8Array([1]),
					uploadedBy: b.helper.id
				}),
			exported: { images: [{ kind: 'cover', uploadedBy: 'Hjälpare Påhittad' }] }
		}
	};

	it.each(Object.entries(ITEMS))('finds, lists, exports and removes %s when nothing else is left', async (_name, { add, patrols = 0, exported }) => {
		const b = await bare();
		expect(await personalDataLeft(b.comp.id)).toEqual({ patrols: 0, other: false });
		expect(await overdue(b.comp.slug)).toBeUndefined();

		await add(b);
		expect(await personalDataLeft(b.comp.id)).toEqual({ patrols, other: patrols === 0 });
		expect(await overdue(b.comp.slug)).toMatchObject({ patrols, owners: 'Ägare Påhittad' });
		const file = JSON.parse(JSON.stringify(await personalDataExport(b.comp.id)));
		expect(file).toMatchObject(exported as object);
		// Nothing that opens a link or signs a command.
		expect(JSON.stringify(file)).not.toMatch(new RegExp(`(key|hash|enc|jwk|prev|sha)-${b.mark}`));

		await anonymiseCompetition(withoutAccount(b.comp.id), b.actor);
		expect(await personalDataLeft(b.comp.id)).toEqual({ patrols: 0, other: false });
		expect(await overdue(b.comp.slug)).toBeUndefined();
	});

	it('leaves no member, and an archived link, of a removed patrol, and nobody who touched it', async () => {
		const b = await bare();
		const token = randomBytes(16).toString('base64url');
		await db.insert(schema.memberWithRemoved).values([
			{ patrolId: b.patrol.id, firstName: 'Alva', lastName: 'Påhittad' },
			{ patrolId: b.patrol.id, firstName: 'Bo', lastName: 'Påhittad', removedAt: new Date(), removedVia: 'import' }
		]);
		await db.insert(schema.statusEvent).values({ patrolId: b.patrol.id, status: 'active', userId: b.helper.id });
		await db.update(schema.score).set({ note: 'Alva grät', userId: b.helper.id }).where(eq(schema.score.id, b.score.id));
		await db
			.update(schema.patrolWithRemoved)
			.set({ manageTokenHash: sha(token), removedAt: new Date(), removedBy: b.helper.id, removedVia: 'organiser' })
			.where(eq(schema.patrolWithRemoved.id, b.patrol.id));

		await anonymiseCompetition(withoutAccount(b.comp.id), b.actor);
		expect(await db.select().from(schema.memberWithRemoved).where(eq(schema.memberWithRemoved.patrolId, b.patrol.id))).toEqual([]);
		expect(await archivedLinkTarget(token)).toBe(`/arkiverad/${b.comp.slug}`);
		const about = [
			await db.select().from(schema.patrolWithRemoved).where(eq(schema.patrolWithRemoved.id, b.patrol.id)),
			await db.select().from(schema.statusEvent).where(eq(schema.statusEvent.patrolId, b.patrol.id)),
			await db.select().from(schema.score).where(eq(schema.score.patrolId, b.patrol.id))
		];
		expect(JSON.stringify(about)).not.toMatch(new RegExp(`grät|${b.helper.id}|${sha(token)}`));
	});

	it('does not count the owners, and exports them all the same', async () => {
		const b = await bare();
		expect(await personalDataLeft(b.comp.id)).toEqual({ patrols: 0, other: false });
		const { organisers } = await personalDataExport(b.comp.id);
		expect(organisers).toEqual([{ name: 'Ägare Påhittad', memberNo: `t-${b.mark}-1`, email: null, role: 'owner' }]);
	});

	it('can be run again: nothing happens when nothing is left, and new data is removed and logged', async () => {
		const b = await bare();
		await device(b);
		expect(await anonymiseCompetition(withoutAccount(b.comp.id), b.actor)).toEqual({ patrols: 1, changed: true });
		const row = async () => (await db.select().from(schema.competition).where(eq(schema.competition.id, b.comp.id)))[0];
		const feed = () => db.select().from(schema.changeLog).where(eq(schema.changeLog.competitionId, b.comp.id));
		const [first, fed] = [await row(), await feed()];

		expect(await anonymiseCompetition(withoutAccount(b.comp.id), b.actor)).toEqual({ patrols: 1, changed: false });
		expect(await row()).toEqual(first);
		expect(await feed()).toEqual(fed);
		expect(await logged(b.comp.id)).toHaveLength(1);

		await db.insert(schema.message).values({ competitionId: b.comp.id, title: 'Hej', body: 'Från en säkerhetskopia' });
		expect(await anonymiseCompetition(withoutAccount(b.comp.id), b.actor)).toEqual({ patrols: 1, changed: true });
		expect(await personalDataLeft(b.comp.id)).toEqual({ patrols: 0, other: false });
		expect(await logged(b.comp.id)).toHaveLength(2);
	});

	it('marks a competition as done, and logs it, also when there was nothing to remove', async () => {
		const b = await bare();
		expect(await anonymiseCompetition(withoutAccount(b.comp.id), b.actor)).toEqual({ patrols: 1, changed: true });
		expect((await db.select().from(schema.competition).where(eq(schema.competition.id, b.comp.id)))[0].anonymisedAt).toBeInstanceOf(Date);
		expect(await logged(b.comp.id)).toHaveLength(1);
	});
});
