<script lang="ts">
	import { enhance } from '$app/forms';
	import type { OrganisationChangeKind } from '#lib/server/organisations.ts';
	import { showOrgNo } from '#lib/identityNumbers.ts';

	let { organisation, form }: { organisation: { name: string; orgNo: string; stoppedAt: Date | null }; form: unknown } = $props();

	let open = $state<OrganisationChangeKind | null>(null);
	const f = $derived(form as null | { section?: string; ok?: boolean; message?: string; errors?: Record<string, string> });
	const errors = $derived((open && f?.section === open && f.errors) || {});
	const done = $derived(!open && f?.section && f.ok ? f.message : null);
	const stopOrOpen = $derived<OrganisationChangeKind>(organisation.stoppedAt ? 'open' : 'stop');
	const toggle = (section: OrganisationChangeKind) => (open = open === section ? null : section);
	const saved =
		() =>
		async ({ update, result }: { update: (o?: { reset?: boolean }) => Promise<void>; result: { type: string } }) => {
			await update({ reset: false });
			if (result.type === 'success') open = null;
		};
</script>

{#snippet problem(field: string)}
	{#if errors[field]}<span class="error-text" id="change-err-{field}">{errors[field]}</span>{/if}
{/snippet}

{#snippet reasonAndSave(button: string)}
	<div class="field">
		<label for="change-reason">Anledning (krävs, minst 10 tecken)</label>
		<textarea
			id="change-reason"
			name="reason"
			rows="2"
			maxlength="500"
			aria-invalid={!!errors.reason}
			aria-describedby={errors.reason ? 'change-err-reason change-help-reason' : 'change-help-reason'}></textarea>
		{@render problem('reason')}
		<span class="muted small" id="change-help-reason">Sparas i händelseloggen och kan aldrig ändras. Skriv inte medlemsnummer.</span>
	</div>
	<div class="buttons">
		<button class="btn btn-primary">{button}</button>
		<button type="button" class="btn btn-ghost" onclick={() => (open = null)}>Avbryt</button>
	</div>
	{#if errors.state}
		<p class="error-text" role="alert">{errors.state} Inget sparades. Ladda om sidan, så ser du hur det är nu.</p>
	{:else if Object.keys(errors).length}
		<p class="error-text" role="alert">Inget sparades. Rätta det som är markerat.</p>
	{/if}
{/snippet}

<div class="buttons">
	<button type="button" class="btn btn-ghost" aria-expanded={open === 'rename'} onclick={() => toggle('rename')}>Byt namn</button>
	<button type="button" class="btn btn-ghost" aria-expanded={open === 'orgNo'} onclick={() => toggle('orgNo')}>Rätta organisationsnumret</button>
	<button type="button" class="btn btn-ghost" aria-expanded={open === stopOrOpen} onclick={() => toggle(stopOrOpen)}>
		{organisation.stoppedAt ? 'Öppna igen' : 'Stoppa'}
	</button>
</div>
{#if done}<p class="done" role="status">{done}</p>{/if}

{#if open === 'rename'}
	<form method="POST" action="?/rename" class="card sa-sec" aria-labelledby="change-h-rename" use:enhance={saved} novalidate>
		<h2 id="change-h-rename">Byt namn</h2>
		<p class="muted">Organisationens serier, och tävlingar som inte är avslutade, får det nya namnet direkt. Det syns på de publika sidorna.</p>
		<div class="field">
			<label for="change-name">Nytt namn</label>
			<input
				id="change-name"
				name="name"
				maxlength="80"
				autocomplete="off"
				value={organisation.name}
				aria-invalid={!!errors.name}
				aria-describedby={errors.name ? 'change-err-name' : undefined}
			/>
			{@render problem('name')}
		</div>
		<fieldset aria-describedby={errors.closed ? 'change-err-closed' : undefined}>
			<legend class="label">Avslutade tävlingar</legend>
			<label><input type="radio" name="closed" value="keep" aria-describedby="change-help-keep" /> Behåller det gamla namnet</label>
			<span class="muted small" id="change-help-keep">
				Det gäller också om en tävling öppnas igen senare. Den får det nya namnet om du då sparar organisationens namn här en gång till.
			</span>
			<label><input type="radio" name="closed" value="rename" /> Får också det nya namnet</label>
			{@render problem('closed')}
		</fieldset>
		{@render reasonAndSave('Spara det nya namnet')}
	</form>
{:else if open === 'orgNo'}
	<form method="POST" action="?/orgNo" class="card sa-sec" aria-labelledby="change-h-no" use:enhance={saved} novalidate>
		<h2 id="change-h-no">Rätta organisationsnumret</h2>
		<p class="muted">För ett nummer som blev fel när organisationen lades till. Tävlingar, serier och företrädare ändras inte.</p>
		<div class="field">
			<label for="change-no">Rätt organisationsnummer</label>
			<input
				id="change-no"
				name="orgNo"
				autocomplete="off"
				placeholder="NNNNNN-NNNN"
				value={showOrgNo(organisation.orgNo)}
				aria-invalid={!!errors.orgNo}
				aria-describedby={errors.orgNo ? 'change-err-orgNo' : undefined}
			/>
			{@render problem('orgNo')}
		</div>
		{@render reasonAndSave('Spara det rätta numret')}
	</form>
{:else if open === 'stop'}
	<form method="POST" action="?/stop" class="card sa-sec" aria-labelledby="change-h-stop" use:enhance={saved} novalidate>
		<h2 id="change-h-stop">Stoppa organisationen</h2>
		<p class="muted">
			Den går då inte att välja för nya tävlingar och serier. Det den redan äger ändras inte. När nästa års tävling skapas från en av dess tävlingar måste en
			annan arrangerande organisation väljas. Du kan öppna den igen när som helst.
		</p>
		{@render reasonAndSave('Stoppa organisationen')}
	</form>
{:else if open === 'open'}
	<form method="POST" action="?/open" class="card sa-sec" aria-labelledby="change-h-open" use:enhance={saved} novalidate>
		<h2 id="change-h-open">Öppna organisationen igen</h2>
		<p class="muted">De som företräder den kan välja den direkt.</p>
		{@render reasonAndSave('Öppna organisationen')}
	</form>
{/if}

<style>
	.buttons {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	form {
		max-width: 860px;
	}
	form p {
		margin: 0;
	}
	fieldset {
		border: 0;
		margin: 0;
		padding: 0;
	}
	fieldset label {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 48px;
	}
	.done {
		margin: 0;
		font-weight: 700;
	}
	.small {
		font-size: 13px;
	}
	textarea {
		min-height: 64px;
	}
	[aria-invalid='true'] {
		border-color: var(--danger);
	}
</style>
