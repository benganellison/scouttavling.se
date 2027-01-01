import { fail } from '@sveltejs/kit';
import { and, desc, eq, inArray, isNull } from 'drizzle-orm';
import { requireCompetition } from '#lib/server/auth.ts';
import { db, schema } from '#lib/server/db/index.ts';
import { inCompetition, recordChange, unlessArchived, type HeldCompetition } from '#lib/server/inCompetition.ts';
import { loadStations } from '#lib/server/prep.ts';
import { asLead } from '#lib/names.ts';
import { setLead } from '#lib/server/leads.ts';
import { activeInvites, decryptSecret, inviteUrl, publicOrigin, qrSvg, rotateInvite } from '#lib/server/invites.ts';

const SF = 'startfinish';
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export async function load(event) {
	const { comp, roles } = await requireCompetition(event, event.params.slug);
	const { stations } = await loadStations(comp.id);
	const [active, activeLeads] = await Promise.all([activeInvites(comp.id), activeInvites(comp.id, { lead: true })]);
	const inviteIds = [...active.values(), ...activeLeads.values()].map((i) => i.id);
	const devices = inviteIds.length
		? await db
				.select({ inviteId: schema.device.inviteId, displayName: schema.device.displayName, lead: schema.device.isLead })
				.from(schema.device)
				.where(and(inArray(schema.device.inviteId, inviteIds), isNull(schema.device.revokedAt)))
		: [];
	const status = (key: string) => {
		const inv = active.get(key);
		const joined = devices.filter((d) => d.inviteId === inv?.id || d.inviteId === activeLeads.get(key)?.id);
		return {
			status: joined.length ? 'joined' : inv ? 'invited' : 'missing',
			devices: joined.map((d) => (d.lead ? asLead(d.displayName) : d.displayName))
		};
	};
	const rows = stations.map((s) => ({ id: s.id, code: s.code, name: s.name, ...status(s.id) }));
	const sf = { id: SF, code: 'S/M', name: 'Start & mål', ...status('') };

	const sel = event.url.searchParams.get('s') ?? (event.url.searchParams.get('role') === SF ? SF : (rows[0]?.id ?? SF));
	const target = sel === SF ? sf : (rows.find((r) => r.id === sel) ?? rows[0] ?? sf);
	// One code at a time on the page: with two, a camera could pick the wrong one.
	const lead = target.id !== SF && event.url.searchParams.get('kod') === 'lead';
	const inv = (lead ? activeLeads : active).get(target.id === SF ? '' : target.id);
	let link: string | null = null;
	let qr: string | null = null;
	if (inv) {
		const secret = await decryptSecret(comp.patrolCodeKey, inv.secretEnc);
		if (secret) {
			link = inviteUrl(publicOrigin(event.url), secret);
			qr = await qrSvg(link);
		}
	}
	// Every connected phone for this station, also those that joined with an older code: HQ must
	// be able to see and disconnect them (a code that leaked, a lost phone).
	const phones = await db
		.select({
			id: schema.device.id,
			name: schema.device.displayName,
			joinedAt: schema.device.createdAt,
			lastSeenAt: schema.device.lastSeenAt,
			isLead: schema.device.isLead,
			/** Joined with the leads' code. */
			leadCode: schema.invite.lead,
			oldCode: schema.invite.revokedAt
		})
		.from(schema.device)
		.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
		.where(
			and(
				eq(schema.device.competitionId, comp.id),
				isNull(schema.device.revokedAt),
				target.id === SF ? and(isNull(schema.invite.stationId), eq(schema.invite.role, 'startfinish')) : eq(schema.invite.stationId, target.id)
			)
		)
		.orderBy(desc(schema.device.createdAt));
	return {
		competition: { slug: comp.slug, name: comp.name },
		rows,
		startFinish: sf,
		/** Replacing codes and disconnecting phones. HQ may only give and remove the role. */
		canManage: roles.includes('owner') || roles.includes('organiser'),
		selected: { ...target, lead, generation: inv?.generation ?? 0, hasInvite: !!inv, link, qr },
		phones: phones.map((p) => ({ ...p, oldCode: !!p.oldCode }))
	};
}

/** The station that the code is for: null for the start & finish desk, undefined when there is none. */
async function targetStation({ id, tx }: HeldCompetition, t: string): Promise<string | null | undefined> {
	if (t === SF) return null;
	const [s] = await tx
		.select({ id: schema.station.id })
		.from(schema.station)
		.where(and(eq(schema.station.id, t), eq(schema.station.competitionId, id)));
	return s?.id;
}

export const actions = {
	/** Creates the first invite, or replaces the current one (the old link stops working). */
	rotate: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const form = await event.request.formData();
		const target = String(form.get('target') ?? '');
		if (target !== SF && !UUID.test(target)) return fail(400, { message: 'Okänd kontroll' });
		const lead = form.get('lead') === '1';
		if (lead && target === SF) return fail(400, { message: 'Start & mål har ingen kontrollansvarig.' });
		const rotate = async (c: HeldCompetition<'edit'>) => {
			const stationId = await targetStation(c, target);
			if (stationId === undefined) return fail(400, { message: 'Okänd kontroll' });
			await rotateInvite(c, stationId, { lead });
			return { rotated: true, message: lead ? 'Den nya koden för kontrollansvariga är klar.' : 'Den nya koden är klar.' };
		};
		return unlessArchived(
			() => inCompetition(comp.id, rotate, { lock: 'edit' }),
			(message) => fail(409, { message })
		);
	},

	/** Disconnects one phone: no more patrol list or messages, and its reports go to HQ's review. */
	disconnect: async (event) => {
		const { comp } = await requireCompetition(event, event.params.slug, ['owner', 'organiser']);
		const id = String((await event.request.formData()).get('device') ?? '');
		if (!UUID.test(id)) return fail(400, { phoneMessage: 'Okänd telefon' });
		const disconnect = () =>
			inCompetition(comp.id, async (c) => {
				const [d] = await c.tx
					.update(schema.device)
					.set({ revokedAt: new Date() })
					.where(and(eq(schema.device.id, id), eq(schema.device.competitionId, c.id), isNull(schema.device.revokedAt)))
					.returning({ id: schema.device.id, name: schema.device.displayName });
				if (!d) return fail(404, { phoneMessage: 'Telefonen finns inte eller är redan frånkopplad' });
				recordChange(c, 'device', d.id);
				return { disconnected: true, phoneMessage: `${d.name} är frånkopplad.` };
			});
		return unlessArchived(disconnect, (phoneMessage) => fail(409, { phoneMessage }));
	},

	/** Gives a phone the role of station lead, or removes it. */
	lead: async (event) => {
		const { comp, user, access } = await requireCompetition(event, event.params.slug);
		const form = await event.request.formData();
		const id = String(form.get('device') ?? '');
		const give = form.get('lead') === '1';
		if (!UUID.test(id)) return fail(400, { phoneMessage: 'Okänd telefon' });
		const actor = access ? { kind: 'site_admin' as const, userId: user.id, reason: access.reason } : { kind: 'user' as const, userId: user.id };
		const [d] = await db
			.select({ name: schema.device.displayName, leadCode: schema.invite.lead, replaced: schema.invite.revokedAt })
			.from(schema.device)
			.innerJoin(schema.invite, eq(schema.invite.id, schema.device.inviteId))
			.where(and(eq(schema.device.id, id), eq(schema.device.competitionId, comp.id)));
		const r = await unlessArchived(
			() => setLead(comp.id, id, give, actor),
			(message) => ({ ok: false as const, status: 409 as const, message })
		);
		if (!r.ok) return fail(r.status, { phoneMessage: r.message });
		return {
			phoneMessage: give
				? `${d.name} är nu kontrollansvarig. Det syns i telefonen nästa gång den har kontakt.`
				: `${d.name} är inte längre kontrollansvarig, men är kvar som funktionär.`,
			/** They can still join again as a lead. */
			codeStillWorks: !give && d.leadCode && !d.replaced
		};
	}
};
