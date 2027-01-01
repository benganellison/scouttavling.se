/**
 * Integration test against the dev/CI database: everything that saves, removes, restores or deletes a patrol or a
 * member, before, during and after the removal of personal data (testing/writers.ts). All data is invented and
 * removed afterwards.
 */
import { describe, vi } from 'vitest';
import type { Fields } from './testing/pageEvent.ts';
import type { World, Writer } from './testing/writers.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));

describe.skipIf(!ok)('writers of patrols (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { eq } = await import('drizzle-orm');
	const { randomToken, sha256 } = await import('./auth.ts');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { testWriters } = await import('./testing/writers.ts');
	const editPage = await import('../../routes/admin/[slug]/patrols/[nr]/edit/+page.server.ts');
	const newPage = await import('../../routes/admin/[slug]/patrols/new/+page.server.ts');
	const listPage = await import('../../routes/admin/[slug]/patrols/+page.server.ts');
	const removedPage = await import('../../routes/admin/[slug]/patrols/removed/+page.server.ts');
	const importPage = await import('../../routes/admin/[slug]/import/+page.server.ts');
	const registerPage = await import('../../routes/t/[slug]/anmal/+page.server.ts');
	const managePage = await import('../../routes/m/[token]/+page.server.ts');

	/** Patrol 101 has a manage link and a member who is removed. The removed patrol's people have the mark. */
	async function setup(w: World) {
		const manageToken = randomToken(16);
		const [{ id }] = w.patrols;
		await db
			.update(schema.patrolWithRemoved)
			.set({ manageTokenHash: await sha256(manageToken) })
			.where(eq(schema.patrolWithRemoved.id, id));
		const [member] = await db
			.insert(schema.memberWithRemoved)
			.values({ patrolId: id, firstName: w.mark, lastName: 'Påhittad', removedAt: new Date(), removedVia: 'organiser' })
			.returning();
		await db.update(schema.memberWithRemoved).set({ lastName: w.mark }).where(eq(schema.memberWithRemoved.patrolId, w.removed.id));
		await db.update(schema.patrolWithRemoved).set({ contactName: w.mark, contactPhone: w.mark }).where(eq(schema.patrolWithRemoved.id, w.removed.id));
		return { ...w, manageToken, removedMember: member.id };
	}
	type W = Awaited<ReturnType<typeof setup>>;

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	/** An action of an admin page that reads a form. Owners may do all of it. */
	const page =
		(action: (event: any) => unknown, form: (w: W) => Fields, params?: Record<string, string>): Writer<W>['act'] =>
		async (w, beforeForm) =>
			action(pageEvent({ slug: w.comp.slug, userId: w.owner, form: form(w), params, beforeForm }));
	/* eslint-enable @typescript-eslint/no-explicit-any */
	const patrolForm = (w: W, number: number): Fields => ({
		name: 'Kvar',
		number: String(number),
		status: 'registered',
		statusWas: 'registered',
		contactName: w.mark,
		contactPhone: '070-123 45 67',
		memberFirst: w.mark,
		memberLast: 'Påhittad'
	});
	const contact = (w: W): Fields => ({
		contactIsLeader: 'on',
		contactPhone: '070-123 45 67',
		contactEmail: `${w.mark}@example.org`,
		firstName: w.mark,
		lastName: 'Påhittad',
		leader: '0'
	});
	const rows = (w: W, row: object) => ({
		payload: JSON.stringify({ rows: [{ troop: '', trackText: '', contactName: w.mark, paid: null, patrolId: null, ...row }], createTracks: [] })
	});

	testWriters<W>(
		{
			'the form of a new patrol': { act: page(newPage.actions.save, (w) => patrolForm(w, 200)) },
			'the form of a patrol': { act: page(editPage.actions.save, (w) => patrolForm(w, 101), { nr: '101' }) },
			'marking as paid': { act: page(listPage.actions.togglePaid, (w) => ({ id: w.patrols[0].id, paid: '1' })) },
			'removing a patrol': {
				// Reads no form.
				act: async (w, before) => {
					await before();
					return page(editPage.actions.delete, () => ({}), { nr: '101' })(w, before);
				}
			},
			'restoring a patrol': { act: page(removedPage.actions.restorePatrol, (w) => ({ id: w.removed.id })) },
			'restoring a member': { act: page(removedPage.actions.restoreMembers, (w) => ({ id: w.removedMember })) },
			'permanently deleting a patrol': { act: page(removedPage.actions.deletePatrol, (w) => ({ id: w.removed.id })) },
			'permanently deleting a member': { act: page(removedPage.actions.deleteMember, (w) => ({ id: w.removedMember })) },
			'an import with a new patrol': { act: page(importPage.actions.commit, (w) => rows(w, { action: 'create', patrolName: 'Ny' })) },
			'an import that updates': { act: page(importPage.actions.commit, (w) => rows(w, { action: 'update', patrolName: 'Ett', patrolId: w.patrols[0].id })) },
			'an import that restores': { act: page(importPage.actions.commit, (w) => rows(w, { action: 'restore', patrolName: 'Borta', patrolId: w.removed.id })) },
			'a registration': {
				act: page(registerPage.actions.default, (w) => ({ ...contact(w), patrolName: 'Anmälda', troop: 'Påhittade kåren', trackId: w.trackId }))
			},
			'the manage page': { act: async (w, beforeForm) => page(managePage.actions.save, contact, { token: w.manageToken })(w, beforeForm) }
		},
		setup
	);
});
