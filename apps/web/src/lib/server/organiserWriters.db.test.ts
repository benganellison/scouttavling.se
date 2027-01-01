/**
 * Integration test against the dev/CI database: what the organisers' pages change apart from patrols and scores,
 * before, during and after the removal of personal data (testing/writers.ts). All data is invented and removed
 * afterwards.
 */
import { describe, vi } from 'vitest';
import type { Fields } from './testing/pageEvent.ts';
import type { World, Writer } from './testing/writers.ts';
import { databaseReady, databaseUrl } from './testing/dbTestEnv.ts';

const URL_ = databaseUrl();
const ok = await databaseReady(URL_);

vi.mock('$app/env/private', () => ({ DATABASE_URL: URL_, ORIGIN: 'http://localhost', GRANT_SIGNING_KEY: undefined }));
vi.mock('$app/env', () => ({ dev: true }));
// Each case makes its own competition, and waits for locks on purpose.
vi.setConfig({ testTimeout: 30_000 });

describe.skipIf(!ok)('writers of the organisers’ pages (database)', async () => {
	const { db, schema } = await import('./db/index.ts');
	const { eq } = await import('drizzle-orm');
	const { randomInt } = await import('node:crypto');
	const { encodePng } = await import('./pngEncode.ts');
	const { DEFAULT_ITEM } = await import('@scouttavling/domain');
	const { pageEvent } = await import('./testing/pageEvent.ts');
	const { testWriters } = await import('./testing/writers.ts');
	const overview = await import('../../routes/admin/[slug]/+page.server.ts');
	const settings = await import('../../routes/admin/[slug]/settings/+page.server.ts');
	const results = await import('../../routes/admin/[slug]/results/+page.server.ts');
	const live = await import('../../routes/admin/[slug]/live/+page.server.ts');
	const messages = await import('../../routes/admin/[slug]/messages/+page.server.ts');
	const invites = await import('../../routes/admin/[slug]/invites/+page.server.ts');
	const stations = await import('../../routes/admin/[slug]/stations/+page.server.ts');
	const volunteerCodes = await import('../../routes/admin/[slug]/print/volunteers/+page.server.ts');
	const adminPage = await import('../../routes/site-admin/c/[slug]/+page.server.ts');
	const leadCodes = await import('../../routes/admin/[slug]/print/leads/+page.server.ts');

	const picture = () => new File([Buffer.from(encodePng(64, 64, () => [0, 54, 96, 255]))], 'bild.png', { type: 'image/png' });

	/** Three days, with both stations on the first, a class and a station that nobody uses, and a cover. */
	async function setup(w: World) {
		await db.update(schema.competition).set({ multiDay: true, endDate: '2099-05-17' }).where(eq(schema.competition.id, w.comp.id));
		const days = await db
			.insert(schema.day)
			.values(['F', 'L', 'S'].map((prefix, i) => ({ competitionId: w.comp.id, date: `2099-05-${15 + i}`, name: `Dag ${i + 1}`, prefix, sort: i + 1 })))
			.returning();
		await db.update(schema.station).set({ dayId: days[0].id }).where(eq(schema.station.competitionId, w.comp.id));
		const [spareTrack] = await db.insert(schema.track).values({ competitionId: w.comp.id, name: 'Rover', sort: 2 }).returning();
		const [spareStation] = await db.insert(schema.station).values({ competitionId: w.comp.id, name: 'Bäcken', sort: 3, dayId: days[0].id }).returning();
		const otherNo = String(randomInt(1e11, 1e12));
		await db.update(schema.appUser).set({ memberNo: otherNo }).where(eq(schema.appUser.id, w.other));
		await settings.actions.upload(pageEvent({ slug: w.comp.slug, userId: w.organiser, form: { kind: 'cover', file: picture() } }));
		return { ...w, days: days.map((d) => d.id), spareTrack: spareTrack.id, spareStation: spareStation.id, otherNo };
	}
	type W = Awaited<ReturnType<typeof setup>>;

	/* eslint-disable @typescript-eslint/no-explicit-any -- each page has its own event type */
	/** An action that reads a form. */
	const page =
		(action: (event: any) => unknown, form: (w: W) => Fields, who: 'owner' | 'organiser' = 'owner'): Writer<W>['act'] =>
		async (w, beforeForm) =>
			action(pageEvent({ slug: w.comp.slug, userId: w[who], form: form(w), beforeForm }));
	/** An action that reads no form. */
	const button =
		(action: (event: any) => unknown): Writer<W>['act'] =>
		async (w, beforeForm) => {
			await beforeForm();
			return action(pageEvent({ slug: w.comp.slug, userId: w.owner, form: {} }));
		};
	/* eslint-enable @typescript-eslint/no-explicit-any */
	const { save, create, move, delete: remove } = stations.actions;

	testWriters<W>(
		{
			'a message': { act: page(messages.actions.send, (w) => ({ title: w.mark, body: `Ring ${w.mark}`, audience: 'all' })) },
			'settings: the basics': {
				act: page(settings.actions.basics, (w) => ({ name: 'Skrivtest', location: 'Skogen', hqPhone: w.mark, owner: 'kar:1', publicResults: 'on' }))
			},
			'the owning organisation, by a site admin': {
				act: async (w, beforeForm) => {
					await db
						.update(schema.appUser)
						.set({ groups: [{ groupNo: '2', name: 'Annan påhittad kår' }] })
						.where(eq(schema.appUser.id, w.owner));
					await db.insert(schema.siteAdmin).values({ userId: w.other, grantedBy: 'cli:test', reason: 'Test' }).onConflictDoNothing();
					return adminPage.actions.owningOrganisation(
						pageEvent({ slug: w.comp.slug, userId: w.other, siteAdmin: true, form: { owner: 'kar:2', reason: 'Ägaren har bett om det' }, beforeForm })
					);
				}
			},
			'settings: registration': {
				act: page(settings.actions.registration, (w) => ({ registrationOpen: 'on', infoText: `Ring ${w.mark}`, confirmationText: `Hälsar ${w.mark}` })),
				stays: ['competition.info_text', 'competition.confirmation_text']
			},
			'settings: the days': { act: page(settings.actions.days, (w) => ({ [`name_${w.days[0]}`]: 'Fredag', [`date_${w.days[2]}`]: '2099-05-18' })) },
			'settings: another day': { act: button(settings.actions.addDay) },
			'settings: a day less': { act: page(settings.actions.removeDay, (w) => ({ id: w.days[2] })) },
			'settings: the classes': { act: page(settings.actions.tracks, (w) => ({ [`track_${w.trackId}`]: 'Spårarna', newTrack: 'Utmanare' })) },
			'settings: a class less': { act: page(settings.actions.removeTrack, (w) => ({ id: w.spareTrack })) },
			'settings: the colour': { act: page(settings.actions.appearance, () => ({ accentColor: '#003660', coverFit: 'cover' })) },
			'settings: an image': { act: page(settings.actions.upload, () => ({ kind: 'event_logo', file: picture() })) },
			'settings: an image less': { act: page(settings.actions.removeImage, () => ({ kind: 'cover' })) },
			'settings: another organiser': { act: page(settings.actions.memberAdd, (w) => ({ memberNo: w.otherNo, role: 'organiser' })) },
			'settings: another role': { act: page(settings.actions.memberRole, (w) => ({ userId: w.organiser, role: 'owner' })) },
			'settings: an organiser less': { act: page(settings.actions.memberRemove, (w) => ({ userId: w.organiser })) },
			'settings: a new owner': { act: page(settings.actions.memberTransfer, (w) => ({ userId: w.organiser })) },
			'settings: an organiser who leaves': { act: page(settings.actions.memberLeave, () => ({}), 'organiser') },
			'the status': { act: page(overview.actions.status, () => ({ to: 'closed' })) },
			'published results': { act: page(results.actions.publish, () => ({ on: '0' })) },
			'the backup mode': { act: page(live.actions.backup, () => ({ on: '1' })) },
			'a new code for a station': { act: page(invites.actions.rotate, (w) => ({ target: w.stations[0] })) },
			'a new code for station leads': { act: page(invites.actions.rotate, (w) => ({ target: w.stations[0], lead: '1' })) },
			'a new code for the start & finish desk': { act: page(invites.actions.rotate, () => ({ target: 'startfinish' })) },
			'codes for the volunteers’ pages': { act: button(volunteerCodes.actions.createMissing) },
			'codes for the leads’ pages': { act: button(leadCodes.actions.createMissing) },
			'a station': {
				act: page(save, (w) => ({
					payload: JSON.stringify({
						id: w.stations[0],
						name: 'Knopar och surrningar',
						customCode: '',
						dayId: w.days[1],
						allTracks: false,
						trackIds: [w.trackId],
						startable: true,
						items: [{ id: null, name: 'Råbandsknop', ...DEFAULT_ITEM, distinctValues: [], countMultiplier: 1, styleMin: 0, styleMax: 5 }]
					})
				}))
			},
			'a new station': { act: page(create, (w) => ({ dayId: w.days[0] })) },
			'a station’s place': { act: page(move, (w) => ({ id: w.stations[0], dir: 'down' })) },
			'a station less': { act: page(remove, (w) => ({ id: w.spareStation })) }
		},
		setup
	);
});
