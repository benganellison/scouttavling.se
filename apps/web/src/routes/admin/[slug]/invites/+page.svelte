<script lang="ts">
	import '#lib/ui/patrols/prep.css';
	import { tick } from 'svelte';
	import { enhance } from '$app/forms';
	import { page } from '$app/state';

	let { data, form } = $props();

	const LABEL: Record<string, { t: string; cls: string }> = {
		joined: { t: 'Har gått med', cls: 'pill-ok' },
		invited: { t: 'Inbjuden', cls: '' },
		missing: { t: 'Saknas', cls: 'pill-warn' }
	};

	let copied = $state(false);
	/** The code the question is about: it must not follow along to another one. */
	let confirmRotate = $state<string | null>(null);
	let codeHeading = $state<HTMLElement>();
	let phonesHeading = $state<HTMLElement>();
	let rotateButton = $state<HTMLElement>();
	let confirmPhone = $state<string | null>(null);
	const sel = $derived(data.selected);
	const isSF = $derived(sel.id === 'startfinish');
	const here = $derived(`?s=${sel.id}${sel.lead ? '&kod=lead' : ''}`);
	const codeKey = $derived(`${sel.id} ${sel.lead}`);
	/** The phones that stop working when the shown code is replaced. */
	const affected = $derived(data.phones.filter((p) => !p.oldCode && p.leadCode === sel.lead).map((p) => p.name));
	const joinedCount = $derived(data.rows.filter((r) => r.status === 'joined').length);

	const fmt = (d: Date | string) =>
		new Date(d).toLocaleString('sv-SE', { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' });

	/** What had the focus is gone when the page has changed: put it somewhere near. */
	const rotate = () => {
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			confirmRotate = null;
			await tick();
			codeHeading?.focus();
		};
	};
	/** The same button gives and removes the role, but SvelteKit takes the focus away after an action. */
	const role = ({ submitter }: { submitter: HTMLElement | null }) => {
		return async ({ update }: { update: () => Promise<void> }) => {
			await update();
			await tick();
			submitter?.focus();
		};
	};
	async function cancelRotate() {
		confirmRotate = null;
		await tick();
		rotateButton?.focus();
	}
	async function cancelDisconnect(id: string) {
		confirmPhone = null;
		await tick();
		document.getElementById(`off-${id}`)?.focus();
	}

	async function copy() {
		if (!sel.link) return;
		try {
			await navigator.clipboard.writeText(sel.link);
			copied = true;
			setTimeout(() => (copied = false), 2500);
		} catch {
			copied = false;
		}
	}
</script>

<svelte:head><title>Funktionärer · {data.competition.name}</title></svelte:head>

<div class="prep">
	<header class="prep-head">
		<div>
			<h1>Funktionärer</h1>
			<p>Inga konton att skapa. Varje kontroll har en egen QR-kod — den som skannar den hamnar direkt på rätt kontroll. Kontrollansvariga har en egen kod.</p>
		</div>
		<nav class="tabs" aria-label="Roll">
			<a href="?s={data.rows[0]?.id ?? 'startfinish'}" data-sveltekit-noscroll aria-current={!isSF ? 'page' : undefined}>Kontroller · {data.rows.length}</a>
			<a href="?s=startfinish" data-sveltekit-noscroll aria-current={isSF ? 'page' : undefined}>Start &amp; mål</a>
		</nav>
	</header>

	<div class="split">
		<section class="list" aria-labelledby="list-h">
			<h2 id="list-h" class="sr-only">Kontroller och funktionärer</h2>
			<table class="prep-table">
				<thead>
					<tr><th scope="col">Kontroll</th><th scope="col">Funktionärer</th><th scope="col">Status</th></tr>
				</thead>
				<tbody>
					{#each [...data.rows, data.startFinish] as r (r.id)}
						<tr class:on={r.id === sel.id} class:sf={r.id === 'startfinish'}>
							<td>
								<a class="rowlink" href="?s={r.id}" data-sveltekit-noscroll data-sveltekit-keepfocus aria-current={r.id === sel.id ? 'true' : undefined}>
									<span class="code">{r.code}</span>
									<span class="sname">{r.name}</span>
								</a>
							</td>
							<td class:muted={!r.devices.length}>{r.devices.length ? r.devices.join(', ') : '— ingen ännu'}</td>
							<td><span class="pill {LABEL[r.status].cls}">{LABEL[r.status].t}</span></td>
						</tr>
					{/each}
				</tbody>
			</table>
			<p class="foot muted">{joinedCount} av {data.rows.length} kontroller har en funktionär som gått med.</p>
		</section>

		<section class="panel" class:lead={sel.lead} aria-labelledby="inv-h">
			{#if !isSF}
				<nav class="codes" aria-label="Kod att visa">
					<a href="?s={sel.id}" data-sveltekit-noscroll data-sveltekit-keepfocus aria-current={!sel.lead ? 'page' : undefined}>Funktionär</a>
					<a href="?s={sel.id}&kod=lead" data-sveltekit-noscroll data-sveltekit-keepfocus aria-current={sel.lead ? 'page' : undefined}>Kontrollansvarig</a>
				</nav>
			{/if}
			<div>
				<span class="eyebrow"
					>{sel.lead ? 'Inbjudan för kontrollansvarig' : 'Inbjudan'}{#if sel.generation > 1}
						· kod {sel.generation}{/if}</span
				>
				<h2 id="inv-h" tabindex="-1" bind:this={codeHeading}>{isSF ? 'Start & mål' : `${sel.code} · ${sel.name}`}</h2>
			</div>
			{#if sel.lead}
				<p class="hint left">
					Den som går med med den här koden blir <strong>kontrollansvarig</strong>: rapporterar som andra, och kan också avgöra konflikter och rätta poäng på
					kontrollen. Ge den bara till dem det gäller, och sätt inte upp den på kontrollen.
				</p>
			{/if}
			{#if sel.qr && sel.link}
				<div
					class="qr"
					role="img"
					aria-label="QR-kod för att gå med {isSF ? 'i start och mål' : `på kontroll ${sel.code}`}{sel.lead ? ' som kontrollansvarig' : ''}"
				>
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- server-generated SVG from qrcode -->
					{@html sel.qr}
				</div>
				<p class="hint">
					Skanna med mobilkameran. Fungerar för flera {sel.lead ? 'kontrollansvariga' : 'funktionärer'} på samma {isSF ? 'station' : 'kontroll'}.
				</p>
				<div class="linkbox">
					<label for="invlink" class="sr-only">Inbjudningslänk{sel.lead ? ' för kontrollansvarig' : ''}</label>
					<input id="invlink" type="text" readonly value={sel.link} onfocus={(e) => e.currentTarget.select()} />
				</div>
				<button type="button" class="btn btn-accent" onclick={copy}>{copied ? 'Länken är kopierad' : 'Kopiera länk'}</button>
				<span class="sr-only" role="status">{copied ? 'Länken är kopierad' : ''}</span>
				{#if sel.lead}<a class="printlink" href="/admin/{data.competition.slug}/print/leads?s={sel.id}">Skriv ut koden på ett eget papper</a>
				{:else if !isSF}<a class="printlink" href="/admin/{data.competition.slug}/print/signs">QR-koden finns också på kontrollskylten i utskrifterna</a>{/if}
				{#if !data.canManage}
					<!-- Only owners and organisers replace codes. -->
				{:else if confirmRotate !== codeKey}
					<button type="button" class="rotate" bind:this={rotateButton} onclick={() => (confirmRotate = codeKey)}> Skapa ny kod (gamla slutar fungera) </button>
				{:else}
					<form method="POST" action="{here}&/rotate" class="confirm" use:enhance={rotate}>
						<input type="hidden" name="target" value={sel.id} />
						{#if sel.lead}<input type="hidden" name="lead" value="1" />{/if}
						<div id="rotate-what" class="what">
							{#if sel.lead}
								<p>
									Den gamla koden för kontrollansvariga slutar fungera, och
									{#if affected.length}telefonerna som gått med med den kopplas från: <strong>{affected.join(', ')}</strong>. De måste skanna den nya koden.{:else}ingen
										telefon har gått med med den.{/if}
								</p>
								<p>Den vanliga koden, skylten och telefonerna som gått med med den påverkas inte.</p>
							{:else}
								<p>
									Den gamla QR-koden och länken slutar fungera, och
									{#if affected.length}telefonerna som gått med med den kopplas från: <strong>{affected.join(', ')}</strong>. De måste skanna den nya koden.{:else}ingen
										telefon har gått med med den.{/if}
									{#if !isSF}Utskrivna skyltar måste skrivas ut igen.{/if}
								</p>
								{#if !isSF}<p>Koden för kontrollansvariga och telefonerna som gått med med den påverkas inte.</p>{/if}
							{/if}
							<p>Vill du bara stänga ute en telefon? Koppla från den under Telefoner.</p>
						</div>
						<div class="row">
							<!-- svelte-ignore a11y_autofocus -->
							<button class="btn btn-accent btn-sm" autofocus aria-describedby="rotate-what">Ja, skapa ny kod</button>
							<button type="button" class="btn btn-onforest btn-sm" onclick={cancelRotate}>Avbryt</button>
						</div>
					</form>
				{/if}
			{:else}
				<p class="hint">
					{#if sel.hasInvite}Den här koden kan inte visas igen. {data.canManage ? 'Skapa en ny kod för att få en QR-kod.' : ''}
					{:else if sel.lead}Ingen kod för kontrollansvariga ännu. Du kan också ge rollen till en telefon som redan gått med, under Telefoner.
					{:else}Ingen inbjudan ännu. {data.canManage ? 'Skapa en kod och ge den till funktionären — via skylten, sms eller e-post.' : ''}{/if}
					{#if !data.canManage}Ägare och arrangörer kan skapa koder.{/if}
				</p>
				{#if data.canManage}
					<form method="POST" action="{here}&/rotate" use:enhance={rotate}>
						<input type="hidden" name="target" value={sel.id} />
						{#if sel.lead}<input type="hidden" name="lead" value="1" />{/if}
						<button class="btn btn-accent wide">{sel.hasInvite ? 'Skapa ny kod' : sel.lead ? 'Skapa kod för kontrollansvarig' : 'Skapa inbjudan'}</button>
					</form>
				{/if}
			{/if}
			<div role="status" class="result">{form?.rotated ? form.message : ''}</div>
			{#if form?.message && !form.rotated}<p class="error-text" role="alert">{form.message}</p>{/if}
		</section>
	</div>

	<section class="phones card" aria-labelledby="ph-h" data-testid="phones">
		<h2 id="ph-h" tabindex="-1" bind:this={phonesHeading}>Telefoner · {isSF ? 'Start & mål' : sel.code}</h2>
		<div role="status" class="result" data-testid="phone-result">
			{#if form?.phoneMessage}
				<p class="notice" class:notice-warn={page.status >= 400 || form.codeStillWorks}>
					<span>
						{form.phoneMessage}
						{#if form.codeStillWorks}
							Koden för kontrollansvariga fungerar fortfarande, så den som har den kan gå med igen som kontrollansvarig. För att hindra det måste koden bytas{data.canManage
								? ':'
								: ' av en ägare eller arrangör.'}
							{#if data.canManage}<a href="?s={sel.id}&kod=lead" data-sveltekit-noscroll>visa koden för kontrollansvariga</a>.{/if}
						{/if}
					</span>
				</p>
			{/if}
		</div>
		{#if data.phones.length === 0}
			<p class="muted small">Ingen telefon har gått med ännu.</p>
		{:else}
			{#if !isSF}
				<p class="muted small">En kontrollansvarig kan avgöra konflikter och rätta poäng på kontrollen. Det kan finnas flera.</p>
			{/if}
			{#if data.canManage}
				<p class="muted small">
					Koppla från en telefon som har kommit bort eller inte ska vara med. Den får inga fler patruller eller meddelanden, och det den skickar hamnar hos
					tävlingsledningen för granskning.
				</p>
			{/if}
			<ul>
				{#each data.phones as ph (ph.id)}
					<li data-testid="phone">
						<div class="who">
							<strong>{ph.name}</strong>
							{#if ph.isLead && !ph.oldCode}<span class="pill small">Kontrollansvarig</span>{/if}
							<span class="muted small">
								Med sedan {fmt(ph.joinedAt)}{ph.lastSeenAt ? ` · senast hörd ${fmt(ph.lastSeenAt)}` : ''}
							</span>
							{#if ph.oldCode}<span class="pill pill-warn small">Gammal kod: får inga uppgifter längre</span>{/if}
						</div>
						{#if confirmPhone === ph.id}
							<form
								method="POST"
								action="{here}&/disconnect"
								class="confirm-row"
								use:enhance={() =>
									async ({ update }) => {
										await update();
										confirmPhone = null;
										await tick();
										phonesHeading?.focus();
									}}
							>
								<input type="hidden" name="device" value={ph.id} />
								<!-- svelte-ignore a11y_autofocus -->
								<button class="btn btn-sm btn-danger" autofocus>Ja, koppla från {ph.name}</button>
								<button type="button" class="btn btn-sm btn-ghost" onclick={() => cancelDisconnect(ph.id)}>Avbryt</button>
							</form>
						{:else}
							<div class="confirm-row">
								{#if !isSF && !ph.oldCode}
									<!-- One button for both, so that the focus can stay on it. -->
									<form method="POST" action="{here}&/lead" use:enhance={role}>
										<input type="hidden" name="device" value={ph.id} />
										<input type="hidden" name="lead" value={ph.isLead ? '0' : '1'} />
										<button
											class="btn btn-sm"
											aria-label={ph.isLead ? `Ta bort rollen kontrollansvarig från ${ph.name}` : `Gör till kontrollansvarig: ${ph.name}`}
											>{ph.isLead ? 'Ta bort rollen' : 'Gör till kontrollansvarig'}</button
										>
									</form>
								{/if}
								{#if data.canManage}
									<button type="button" class="btn btn-sm" id="off-{ph.id}" aria-label="Koppla från {ph.name}" onclick={() => (confirmPhone = ph.id)}
										>Koppla från…</button
									>
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{/if}
	</section>
</div>

<style>
	.phones {
		display: grid;
		gap: 10px;
		align-content: start;
	}
	.phones p {
		margin: 0;
	}
	.phones h2 {
		margin: 0;
		font-size: 18px;
	}
	.phones ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: grid;
		gap: 8px;
	}
	.phones li {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
		padding: 10px 0;
		border-top: 1px solid var(--line);
	}
	.phones li:first-child {
		border-top: 0;
	}
	.phones .who {
		display: grid;
		justify-items: start;
		gap: 2px;
		min-width: 0;
	}
	.phones form {
		margin: 0;
	}
	.confirm-row {
		display: flex;
		gap: 8px;
		flex-wrap: wrap;
		justify-content: flex-end;
	}
	@media (max-width: 700px) {
		.confirm-row {
			justify-content: flex-start;
		}
	}
	.tabs {
		display: flex;
		gap: 6px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: 999px;
		padding: 4px;
	}
	.tabs a {
		padding: 10px 16px;
		border-radius: 999px;
		color: var(--ink-2);
		font-weight: 700;
		font-size: 14px;
		text-decoration: none;
	}
	.tabs a[aria-current] {
		background: var(--brand);
		color: #fff;
		font-weight: 800;
	}
	.split {
		display: flex;
		flex-wrap: wrap;
		gap: 18px;
		align-items: flex-start;
	}
	.list {
		flex: 999 1 480px;
		min-width: 0;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--r-lg);
		overflow-x: auto;
	}
	.list tr.on td {
		background: var(--ok-tint);
	}
	.list tr.on td:first-child {
		box-shadow: inset 4px 0 0 var(--brand);
	}
	.list tr.sf td {
		border-top: 2px solid var(--line);
	}
	.rowlink {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 40px;
		text-decoration: none;
		color: var(--ink);
	}
	.rowlink:hover .sname {
		text-decoration: underline;
	}
	.code {
		min-width: 36px;
		height: 30px;
		padding: 0 6px;
		border-radius: 8px;
		background: var(--tint);
		display: inline-flex;
		align-items: center;
		justify-content: center;
		font-weight: 800;
		font-size: 13px;
		flex: none;
	}
	.sname {
		font-weight: 800;
	}
	.foot {
		margin: 0;
		padding: 12px 18px;
		font-size: 13px;
		border-top: 1px solid var(--line);
	}
	.panel {
		flex: 1 1 340px;
		min-width: 0;
		background: var(--brand);
		color: #fff;
		border-radius: 20px;
		padding: 24px;
		display: flex;
		flex-direction: column;
		gap: 14px;
		position: sticky;
		top: 16px;
	}
	.eyebrow {
		font-size: 12px;
		font-weight: 800;
		letter-spacing: 0.08em;
		text-transform: uppercase;
		color: var(--on-brand-hi);
	}
	.panel h2 {
		font-size: 26px;
		margin-top: 2px;
	}
	.qr {
		background: #fff;
		border-radius: 18px;
		padding: 18px;
		display: flex;
		justify-content: center;
	}
	.qr :global(svg) {
		width: 220px;
		height: 220px;
		display: block;
	}
	.hint {
		margin: 0;
		font-size: 14px;
		color: var(--on-brand);
		text-align: center;
		line-height: 1.45;
	}
	.hint.left {
		text-align: left;
	}
	.panel.lead {
		border: 6px solid var(--orange);
		padding: 18px;
	}
	.codes {
		display: flex;
		gap: 4px;
		padding: 4px;
		border-radius: 999px;
		background: var(--brand-dark);
	}
	.codes a {
		flex: 1;
		padding: 10px 12px;
		border-radius: 999px;
		color: #fff;
		font-weight: 700;
		font-size: 14px;
		text-align: center;
		text-decoration: none;
	}
	.codes a[aria-current] {
		background: #fff;
		color: var(--brand);
		font-weight: 800;
	}
	.result:empty {
		display: none;
	}
	.what {
		display: grid;
		gap: 8px;
	}
	.what p {
		margin: 0;
	}
	.linkbox input {
		background: var(--brand-dark);
		border-color: var(--line-on-brand);
		color: #fff;
		font-size: 13px;
	}
	.printlink {
		color: #fff;
		font-weight: 700;
		font-size: 14px;
		text-align: center;
	}
	.printlink:hover {
		color: var(--on-brand-hi);
	}
	.rotate {
		min-height: 44px;
		border: 0;
		background: transparent;
		color: var(--on-brand-hi);
		font-weight: 800;
		font-size: 14px;
		cursor: pointer;
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 10px;
		background: var(--brand-dark);
		border-radius: 14px;
		padding: 14px;
		font-size: 14px;
		color: var(--on-brand);
	}
	.btn-onforest {
		background: transparent;
		border-color: var(--line-on-brand);
		color: #fff;
	}
	.btn-onforest:hover {
		color: #fff;
		border-color: #fff;
	}
	.wide {
		width: 100%;
	}
	.panel .error-text {
		color: var(--on-brand-hi);
	}
</style>
