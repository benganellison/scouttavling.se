<script lang="ts">
	import { untrack } from 'svelte';
	import { enhance } from '$app/forms';
	import PublicShell from '#lib/ui/public/PublicShell.svelte';
	import TrackChip from '#lib/ui/brand/TrackChip.svelte';
	import MembersEditor from '#lib/ui/public/MembersEditor.svelte';
	import SameAsLeader from '#lib/ui/patrols/SameAsLeader.svelte';
	import CopyLink from '#lib/ui/public/CopyLink.svelte';
	import StatusPill from '#lib/ui/patrols/StatusPill.svelte';
	import { dateRange } from '#lib/ui/admin/format.ts';
	import { blankMember, fullName, leaderIn, sameName } from '#lib/patrolLeader.ts';
	import { CONTACT_DETAILS, contactNotice, type ContactDetail, type FormErrors, type RawMember, type RawRegistration } from '#lib/registration/rules.ts';

	let { data, form } = $props();
	const p = $derived(data.patrol);

	// Form state is seeded once from the server data; the page owns it afterwards.
	const seed = untrack(() => {
		const init = (form && 'values' in form ? form.values : null) as RawRegistration | null;
		const rows: RawMember[] = init?.members.length ? init.members : data.members.map((m) => ({ ...m }));
		return {
			members: rows.length ? rows : [blankMember()],
			contactIsLeader: init?.contactIsLeader ?? data.patrol.contactIsLeader,
			contactName: init?.contactName ?? (data.patrol.contactIsLeader ? '' : data.patrol.contactName),
			contactPhone: init?.contactPhone ?? data.patrol.contactPhone,
			contactEmail: init?.contactEmail ?? data.patrol.contactEmail
		};
	});
	let members = $state<RawMember[]>(seed.members);
	let contactIsLeader = $state(seed.contactIsLeader);
	let contactName = $state(seed.contactName);
	let contactPhone = $state(seed.contactPhone);
	let contactEmail = $state(seed.contactEmail);
	let saving = $state(false);
	const errors = $derived((form && 'errors' in form ? form.errors : {}) as FormErrors);
	const saved = $derived(Boolean(form && 'saved' in form && form.saved));

	const marked = $derived(members.find((m) => m.isLeader));
	const leader = $derived(leaderIn(members));
	const savedLeader = $derived(data.members.find((m) => m.isLeader));
	/** Somebody else is becoming the contact, or just became: what is still the former contact's. */
	const contactLeft = $derived.by((): readonly ContactDetail[] => {
		if (!contactIsLeader || !leader) return [];
		if (!savedLeader || !p.contactIsLeader || marked?.id === savedLeader.id) return (form && 'check' in form && form.check) || [];
		const same = { phone: contactPhone.trim() === p.contactPhone, email: contactEmail.trim().toLowerCase() === p.contactEmail };
		return CONTACT_DETAILS.filter((d) => same[d]);
	});

	/** Rows that were new are members now: without their id, a new name for one of them would be a new member. */
	function learnIds() {
		const known = new Set(members.map((m) => m.id));
		const fresh = data.members.filter((m) => !known.has(m.id));
		for (const m of members) {
			if (data.members.some((d) => d.id === m.id)) continue;
			const i = fresh.findIndex((d) => sameName(fullName(d), fullName(m)));
			m.id = i < 0 ? undefined : fresh.splice(i, 1)[0].id;
		}
	}
</script>

<svelte:head>
	<title>Patrullpass {p.number} · {data.comp.name}</title>
	<meta name="robots" content="noindex, nofollow" />
	<meta name="referrer" content="no-referrer" />
</svelte:head>

<PublicShell title={data.comp.name} eyebrow="Patrullpass" branding={data.branding}>
	{#if data.comp.status === 'closed'}
		<p class="note" role="note">Tävlingen är avslutad. Tack för att ni var med!</p>
	{/if}

	<article class="pass" aria-labelledby="h-pass" data-testid="patrol-pass">
		<div class="pass-top">
			<span class="pass-comp">{data.comp.name} · {dateRange(data.comp.startDate, data.comp.endDate)}</span>
			<div class="pass-head">
				<span class="pass-nr"><span class="sr-only">Patrullnummer </span>{p.number}</span>
				<div class="pass-name">
					<h1 id="h-pass">{p.name}</h1>
					<span>{p.troop}</span>
				</div>
			</div>
		</div>
		<div class="pass-body">
			<dl>
				<div>
					<dt>Klass</dt>
					<dd class="trk">
						{#if p.track}<TrackChip color={data.trackColor} />{/if}{p.track || '–'}
					</dd>
				</div>
				<div>
					<dt>Startkontroll</dt>
					<dd>{p.start ?? 'Delas ut före start'}</dd>
				</div>
				<div>
					<dt>Status</dt>
					<dd><StatusPill status={p.status} /></dd>
				</div>
			</dl>
			<figure class="qr" data-testid="patrol-qr">
				<div role="img" aria-label="QR-kod för patrull {p.number} {p.name}">
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- server-generated SVG from qrcode -->
					{@html data.qr}
				</div>
				<figcaption>Visa koden på kontrollerna</figcaption>
			</figure>
		</div>
	</article>

	<section class="card bookmark" aria-labelledby="h-bm">
		<h2 id="h-bm">Spara den här sidan</h2>
		<p>Bokmärk sidan eller lägg den på hemskärmen. Länken är personlig – dela den bara med andra ledare i patrullen.</p>
	</section>

	{#if data.followUrl}
		<section class="card stack-s" aria-labelledby="h-follow">
			<h2 id="h-follow">Följ patrullen</h2>
			<p class="muted">Dela med föräldrar och ledare. Visar var patrullen är och hur det går under dagen, men inga namn på scouterna eller kontaktuppgifter.</p>
			<CopyLink url={data.followUrl} label="Följ-länk" testid="follow-link" />
		</section>
	{/if}

	{#if data.canEdit}
		<form
			method="POST"
			action="?/save"
			class="card stack-s"
			novalidate
			use:enhance={() => {
				saving = true;
				return async ({ update }) => {
					saving = false;
					await update({ reset: false });
					learnIds();
				};
			}}
		>
			<h2>Scouter</h2>
			<p class="muted">Ändra fram till att anmälan stänger {data.closesText}.</p>
			<p class="muted">Har en scout tagits bort av misstag? Kontakta arrangören, som kan ångra det.</p>
			<p class="muted" data-testid="kept-until">
				Den du tar bort här syns inte längre i patrullen, men uppgifterna sparas tills en av tävlingens ägare tar bort alla personuppgifter. Det görs för hand
				efter tävlingen. Vill du att de raderas tidigare? Kontakta arrangören.
				<a href="/personuppgifter?t={data.comp.slug}">Så hanterar vi personuppgifter</a>
			</p>
			<MembersEditor bind:members {errors} />
			{#if !leader && !errors.leader}<p class="check" data-testid="leader-missing">Patrulledare saknas. Markera vem av scouterna som är det.</p>{/if}
			<h2 class="mt">Kontaktperson</h2>
			<SameAsLeader bind:checked={contactIsLeader} {leader} />
			{#if !contactIsLeader}
				<div class="field">
					<label for="contactName">Namn</label>
					<input
						id="contactName"
						name="contactName"
						bind:value={contactName}
						autocomplete="name"
						aria-invalid={errors.contactName ? 'true' : undefined}
						aria-describedby={errors.contactName ? 'err-contactName' : undefined}
					/>
					{#if errors.contactName}<span class="error-text" id="err-contactName">{errors.contactName}</span>{/if}
				</div>
			{/if}
			{#if contactLeft.length}<p class="check" role="status" data-testid="check-contact">{contactNotice(leader, contactLeft)}</p>{/if}
			<div class="field">
				<label for="contactPhone">Mobilnummer</label>
				<input
					id="contactPhone"
					name="contactPhone"
					type="tel"
					inputmode="tel"
					bind:value={contactPhone}
					autocomplete="tel"
					aria-invalid={errors.contactPhone ? 'true' : undefined}
					aria-describedby={errors.contactPhone ? 'err-contactPhone' : undefined}
				/>
				{#if errors.contactPhone}<span class="error-text" id="err-contactPhone">{errors.contactPhone}</span>{/if}
			</div>
			<div class="field">
				<label for="contactEmail">E-post</label>
				<input
					id="contactEmail"
					name="contactEmail"
					type="email"
					inputmode="email"
					bind:value={contactEmail}
					autocomplete="email"
					aria-invalid={errors.contactEmail ? 'true' : undefined}
					aria-describedby={errors.contactEmail ? 'err-contactEmail' : undefined}
				/>
				{#if errors.contactEmail}<span class="error-text" id="err-contactEmail">{errors.contactEmail}</span>{/if}
			</div>
			{#if errors.form}<p class="error-text" role="alert">{errors.form}</p>{/if}
			<div class="act">
				<button class="btn btn-primary save" disabled={saving}>{saving ? 'Sparar…' : 'Spara ändringar'}</button>
				{#if saved}<span class="pill pill-ok" role="status">Sparat</span>{/if}
			</div>
		</form>
	{:else}
		<section class="card stack-s" aria-labelledby="h-members">
			<h2 id="h-members">Scouter</h2>
			<ol class="ro">
				{#each data.members as m (m.id)}<li>{m.firstName} {m.lastName}{m.isLeader ? ' (patrulledare)' : ''}</li>{/each}
			</ol>
			<h2 class="mt">Kontaktperson</h2>
			<p>{p.contactName}<br /><span class="muted">{p.contactPhone} · {p.contactEmail}</span></p>
			{#if data.comp.status !== 'closed'}
				<p class="muted small" data-testid="edit-closed">
					Anmälan är stängd. Kontakta arrangören{data.comp.hqPhone ? ` (${data.comp.hqPhone})` : ''} om något behöver ändras.
				</p>
			{/if}
			<p class="muted small">
				Vill du att uppgifterna raderas? Kontakta arrangören. <a href="/personuppgifter?t={data.comp.slug}">Så hanterar vi personuppgifter</a>
			</p>
		</section>
	{/if}
</PublicShell>

<style>
	.note {
		margin: 0;
		background: var(--ok-tint);
		border-radius: var(--r-md);
		padding: 12px 14px;
		font-weight: 700;
		color: var(--brand);
	}
	.pass {
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--r-xl);
		overflow: hidden;
		box-shadow: 0 8px 28px rgb(15 31 23 / 10%);
	}
	.pass-top {
		background: var(--brand);
		color: #fff;
		padding: 16px 18px;
		display: flex;
		flex-direction: column;
		gap: 10px;
		border-bottom: 6px solid var(--event-stripe, var(--orange));
	}
	.trk {
		display: inline-flex;
		align-items: center;
		gap: 8px;
	}
	.pass-comp {
		font-size: 13px;
		font-weight: 800;
		color: var(--on-brand);
	}
	.pass-head {
		display: flex;
		align-items: center;
		gap: 14px;
	}
	.pass-nr {
		flex: none;
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 44px;
		line-height: 1;
		background: #fff;
		color: var(--ink);
		border-radius: var(--r-md);
		padding: 8px 12px;
	}
	.pass-name {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.pass-name h1 {
		font-size: 28px;
		font-weight: 800;
		overflow-wrap: anywhere;
	}
	.pass-name span {
		color: var(--on-brand);
		font-weight: 700;
	}
	.pass-body {
		padding: 16px 18px 18px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}
	dl {
		margin: 0;
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 12px;
	}
	dl div:last-child {
		grid-column: 1 / -1;
	}
	dt {
		font-size: 12px;
		font-weight: 800;
		text-transform: uppercase;
		letter-spacing: 0.05em;
		color: var(--ink-3);
	}
	dd {
		margin: 2px 0 0;
		font-weight: 800;
		font-size: 17px;
	}
	.qr {
		margin: 0;
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 6px;
	}
	.qr :global(svg) {
		width: min(240px, 70vw);
		height: auto;
		display: block;
	}
	figcaption {
		font-size: 14px;
		color: var(--ink-2);
		font-weight: 700;
	}
	.bookmark {
		border: 2px solid var(--orange);
		background: var(--warn-tint);
	}
	.bookmark p {
		margin: 6px 0 0;
	}
	h2 {
		font-size: 20px;
		font-weight: 800;
	}
	.mt {
		margin-top: 8px;
	}
	.stack-s {
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.stack-s p {
		margin: 0;
	}
	.act {
		display: flex;
		align-items: center;
		gap: 12px;
	}
	.save {
		min-height: 56px;
		flex: 1;
	}
	.check {
		background: var(--warn-tint);
		color: var(--warn-ink);
		border-radius: var(--r-sm);
		padding: 10px 12px;
		font-weight: 700;
	}
	.ro {
		margin: 0;
		padding-left: 22px;
		display: flex;
		flex-direction: column;
		gap: 4px;
		font-weight: 700;
	}
	.small {
		font-size: 14px;
	}
	[aria-invalid='true'] {
		border-color: var(--danger);
	}
</style>
