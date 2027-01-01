/**
 * A site admin's reason, sent through every form that has one and the command line: what is kept in the audit log, and
 * what is refused. All data is invented.
 */
import { afterAll, describe, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import type { Fields } from './testing/pageEvent.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

const run = promisify(execFile);
const WEB = fileURLToPath(new URL('../../..', import.meta.url));

describe.skipIf(!ok)('a reason from a site admin (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { eq, inArray } = await import('drizzle-orm');
	const { randomBytes, randomInt } = await import('node:crypto');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const competitionPage = await import('../../routes/site-admin/c/[slug]/+page.server.ts');
	const seriesPage = await import('../../routes/site-admin/s/[slug]/+page.server.ts');
	const userPage = await import('../../routes/site-admin/u/[memberNo]/+page.server.ts');
	const { listMembers } = await import('./ownership.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');

	const made = { users: [] as string[], comps: [] as string[], series: [] as string[] };
	afterAll(async () => {
		if (made.comps.length) await db.delete(schema.competition).where(inArray(schema.competition.id, made.comps));
		if (made.series.length) await db.delete(schema.series).where(inArray(schema.series.id, made.series));
		if (made.users.length) await db.delete(schema.appUser).where(inArray(schema.appUser.id, made.users));
	});

	let nextNo = randomInt(10_000, 99_000);
	async function person() {
		const memberNo = String(nextNo++);
		const [u] = await db.insert(schema.appUser).values({ memberNo, name: 'Påhittad' }).returning();
		made.users.push(u.id);
		return u;
	}
	async function world(status: 'live' | 'closed' = 'live') {
		const [admin, owner, organiser, other] = [await person(), await person(), await person(), await person()];
		await db.insert(schema.siteAdmin).values({ userId: admin.id, grantedBy: 'cli:test', reason: 'Påhittad anledning' });
		const [series] = await db
			.insert(schema.series)
			.values({ slug: `kr-${randomBytes(5).toString('hex')}`, name: 'Påhittsserien' })
			.returning();
		made.series.push(series.id);
		const [comp] = await db
			.insert(schema.competition)
			.values({
				slug: `kr-${randomBytes(5).toString('hex')}`,
				name: 'Påhittstävlingen',
				startDate: '2099-05-16',
				endDate: '2099-05-16',
				patrolCodeKey: 'k',
				status
			})
			.returning();
		made.comps.push(comp.id);
		await db.insert(schema.competitionMember).values([
			{ competitionId: comp.id, userId: owner.id, role: 'owner' },
			{ competitionId: comp.id, userId: organiser.id, role: 'organiser' }
		]);
		await db.insert(schema.seriesMember).values([
			{ seriesId: series.id, userId: owner.id, role: 'owner' },
			{ seriesId: series.id, userId: organiser.id, role: 'organiser' }
		]);
		return { admin, owner, organiser, other, comp, series };
	}
	type World = Awaited<ReturnType<typeof world>>;
	const logged = (w: World) => db.select().from(schema.auditLog).where(eq(schema.auditLog.actorUserId, w.admin.id)).orderBy(schema.auditLog.at);

	const post = (w: World, slug: string, form: Fields, params = {}) => pageEvent({ slug, userId: w.admin.id, siteAdmin: true, form, params });
	type Act = (w: World, reason: Fields[string]) => Promise<unknown>;
	const c = competitionPage.actions;
	const s = seriesPage.actions;
	const forms: Record<string, { status?: 'closed'; act: Act }> = {
		'access to a competition': { act: (w, reason) => c.access(post(w, w.comp.slug, { reason, hours: '2' })) },
		'suspending a competition': { act: (w, reason) => c.suspend(post(w, w.comp.slug, { reason, suspend: '1' })) },
		'suspending a user': { act: (w, reason) => userPage.actions.suspend(post(w, '', { reason, suspend: '1' }, { memberNo: w.owner.memberNo })) },
		'removing personal data': {
			status: 'closed',
			act: (w, reason) => c.anonymise(post(w, w.comp.slug, { reason, confirm: w.comp.name }))
		},
		'adding to a competition': { act: (w, reason) => c.memberAdd(post(w, w.comp.slug, { reason, memberNo: w.other.memberNo, role: 'organiser' })) },
		'a role in a competition': { act: (w, reason) => c.memberRole(post(w, w.comp.slug, { reason, userId: w.organiser.id, role: 'owner' })) },
		'removing from a competition': { act: (w, reason) => c.memberRemove(post(w, w.comp.slug, { reason, userId: w.organiser.id })) },
		'replacing a competition’s owner': { act: (w, reason) => c.ownerReplace(post(w, w.comp.slug, { reason, userId: w.owner.id, memberNo: w.other.memberNo })) },
		'adding to a series': { act: (w, reason) => s.memberAdd(post(w, w.series.slug, { reason, memberNo: w.other.memberNo, role: 'organiser' })) },
		'a role in a series': { act: (w, reason) => s.memberRole(post(w, w.series.slug, { reason, userId: w.organiser.id, role: 'owner' })) },
		'removing from a series': { act: (w, reason) => s.memberRemove(post(w, w.series.slug, { reason, userId: w.organiser.id })) },
		'replacing a series’ owner': { act: (w, reason) => s.ownerReplace(post(w, w.series.slug, { reason, userId: w.owner.id, memberNo: w.other.memberNo })) }
	};

	describe.each(Object.entries(forms))('%s', (_, { status, act }) => {
		it('takes an ordinary reason', async () => {
			const w = await world(status);
			expect(await act(w, 'Begäran från distriktet, ärende 2026-14')).toMatchObject({ ok: true });
			expect((await logged(w)).map((r) => r.reason)).toEqual(['Begäran från distriktet, ärende 2026-14']);
		});
		it.each([
			['the member number of somebody it is about', (w: World) => `Medlem ${w.owner.memberNo} bad om det`],
			['what could be another member number', () => 'Medlem 3000001 bad om det'],
			['a personnummer', () => 'Det är 100512-1234 som bad om det']
		])('refuses %s, and nothing is logged', async (_what, reason) => {
			const w = await world(status);
			const answer = await act(w, reason(w));
			expect((await logged(w)).map((r) => r.reason)).toEqual([]);
			expect(answer).toMatchObject({ status: 400 });
			expect(JSON.stringify(answer)).toContain('Anledningen innehåller');
		});
		it('takes only text', async () => {
			const w = await world(status);
			const nul = await act(w, 'En påhittad\0anledning').catch((e: unknown) => e);
			const file = await act(w, new File(['En påhittad anledning'], 'anledning.txt'));
			expect((await logged(w)).map((r) => r.reason)).toEqual([]);
			expect([nul, file]).toMatchObject([{ status: 400 }, { status: 400 }]);
		});
	});

	it.each(['memberAdd', 'ownerReplace'] as const)('%s refuses the member number typed beside the reason', async (action) => {
		const w = await world();
		const form = { reason: `Medlem ${w.other.memberNo} tar över`, userId: w.owner.id, memberNo: w.other.memberNo };
		for (const answer of [await c[action](post(w, w.comp.slug, form)), await s[action](post(w, w.series.slug, form))])
			expect(answer).toMatchObject({ status: 400, data: { errors: { reason: expect.stringContaining('ett medlemsnummer') }, memberNo: w.other.memberNo } });
		expect(await logged(w)).toEqual([]);
	});

	it('the reason for temporary access is logged with what is done with it', async () => {
		const w = await world();
		const reason = 'Ägaren bad om hjälp med kontrollerna';
		await c.access(post(w, w.comp.slug, { reason, hours: '2' }));
		await settings.actions.memberAdd(post(w, w.comp.slug, { memberNo: w.other.memberNo, role: 'organiser' }));
		const { access } = await competitionPage.load(pageEvent({ slug: w.comp.slug, userId: w.admin.id, siteAdmin: true }));
		await c.endAccess(post(w, w.comp.slug, { id: access!.id }));
		expect((await logged(w)).map((r) => [r.action, r.reason])).toEqual([
			['access.grant', reason],
			['member.add', reason],
			['access.end', reason]
		]);
	});

	it('a refused reason gives no temporary access', async () => {
		const w = await world();
		await c.access(post(w, w.comp.slug, { reason: 'Medlem 3000001 bad om det', hours: '2' }));
		const { access } = await competitionPage.load(pageEvent({ slug: w.comp.slug, userId: w.admin.id, siteAdmin: true }));
		expect(access).toBeNull();
	});

	describe('replacing an owner', () => {
		const REASON = 'Ägaren har slutat';
		it.each([
			['an organiser', (w: World) => w.organiser.id],
			['somebody without a role', (w: World) => w.admin.id],
			['something else than a person', () => 'Medlem 3000001']
		])('is refused for %s', async (_who, replaced) => {
			const w = await world();
			const form = { reason: REASON, userId: replaced(w), memberNo: w.other.memberNo };
			for (const answer of [await c.ownerReplace(post(w, w.comp.slug, form)), await s.ownerReplace(post(w, w.series.slug, form))])
				expect(answer).toMatchObject({ status: 400, data: { errors: { replace: expect.stringContaining('inte ägare nu') } } });
			expect(await logged(w)).toEqual([]);
			for (const scope of [{ kind: 'competition', id: w.comp.id } as const, { kind: 'series', id: w.series.id } as const])
				expect((await listMembers(scope)).map((m) => [m.userId, m.role])).toEqual([
					[w.owner.id, 'owner'],
					[w.organiser.id, 'organiser']
				]);
		});
	});

	describe('on the command line', () => {
		const cli = (command: 'grant' | 'revoke', memberNo: string, reason: string) =>
			run('node', ['scripts/site-admin.ts', command, memberNo, '--reason', reason], {
				cwd: WEB,
				env: { ...process.env, DATABASE_URL: URL_, SITE_ADMIN_OPERATOR: 'vitest' }
			});
		const reasonsAbout = async (userId: string) =>
			(await db.select().from(schema.auditLog).where(eq(schema.auditLog.targetId, userId)).orderBy(schema.auditLog.at)).map((r) => r.reason);

		it.each([
			['the person’s own member number', (no: string) => `Medlem ${no} är driftansvarig`],
			['what could be another member number', () => 'Medlem 3000001 bad om det'],
			['a personnummer', () => 'Det är 100512-1234 som bad om det']
		])('is refused with %s', async (_what, reason) => {
			const { other } = await world();
			for (const command of ['grant', 'revoke'] as const) {
				const refused = await cli(command, other.memberNo, reason(other.memberNo)).catch((e: unknown) => e);
				expect(refused).toMatchObject({ code: 2, stderr: expect.stringContaining('kept for ever') });
				expect((refused as { stderr: string }).stderr).not.toMatch(/\d{5}/);
			}
			expect(await reasonsAbout(other.id)).toEqual([]);
		});

		it('has at least 10 characters that show', async () => {
			const { other } = await world();
			const refused = await cli('grant', other.memberNo, `Slutat${'\u200b'.repeat(12)}`).catch((e: unknown) => e);
			expect(refused).toMatchObject({ code: 2, stderr: expect.stringContaining('at least 10 characters') });
			expect(await reasonsAbout(other.id)).toEqual([]);
		});

		it('is logged otherwise', async () => {
			const { other } = await world();
			await cli('grant', other.memberNo, 'Driftansvarig från 2026-10-15');
			await cli('revoke', other.memberNo, 'Slutar som driftansvarig');
			expect(await reasonsAbout(other.id)).toEqual(['Driftansvarig från 2026-10-15', 'Slutar som driftansvarig']);
		});
	});
});
