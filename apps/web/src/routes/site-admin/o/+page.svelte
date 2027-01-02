<script lang="ts">
	import { enhance } from '$app/forms';
	import { showOrgNo } from '#lib/identityNumbers.ts';

	let { data, form } = $props();
	const errors = $derived<Record<string, string>>(form?.errors ?? {});
	const values = $derived(form?.values);
	const day = (d: Date) => d.toLocaleDateString('sv-SE', { dateStyle: 'medium', timeZone: 'Europe/Stockholm' });
</script>

<svelte:head><title>Organisationer · Plattformsadmin</title></svelte:head>

{#snippet problem(field: string)}
	{#if errors[field]}<span class="error-text" id="err-{field}">{errors[field]}</span>{/if}
{/snippet}

<h1 class="sa-h1">Organisationer utanför Scoutnet</h1>
<p class="muted lead">Föreningar som inte finns i Scoutnet men arrangerar tävlingar, till exempel ett samarbete mellan några kårer.</p>

<section class="card sa-sec" aria-labelledby="h-list">
	<h2 id="h-list">Tillagda <span class="muted n">{data.organisations.length}</span></h2>
	{#if data.organisations.length === 0}<p class="muted">Inga än.</p>{/if}
	<ul class="rows" data-testid="organisations" hidden={data.organisations.length === 0}>
		{#each data.organisations as o (o.id)}
			<li>
				<a href="/site-admin/o/{o.id}"><strong>{o.name}</strong></a>{#if o.stoppedAt}<span class="pill pill-bad">Stoppad</span>{/if}{#if o.whyNobodyCanAct}<span
						class="pill pill-warn">Ingen kan företräda den</span
					>{/if}<span class="muted small">{showOrgNo(o.orgNo)} · tillagd {day(o.createdAt)}</span>
			</li>
		{/each}
	</ul>
</section>

<section class="card sa-sec" aria-labelledby="h-add">
	<h2 id="h-add">Lägg till en organisation</h2>
	<p class="muted">
		Kontrollera först att det inte är en kår eller ett distrikt. De kommer från ScoutID, och appen kan inte se skillnaden. Organisationen blir
		personuppgiftsansvarig för sina tävlingar.
	</p>
	<form method="POST" action="?/add" class="stack" use:enhance>
		<div class="field">
			<label for="o-name">Organisationens namn</label>
			<input
				id="o-name"
				name="name"
				required
				maxlength="80"
				autocomplete="off"
				value={values?.name ?? ''}
				aria-invalid={!!errors.name}
				aria-describedby={errors.name ? 'err-name' : undefined}
			/>
			{@render problem('name')}
		</div>
		<div class="field">
			<label for="o-no">Organisationsnummer</label>
			<input
				id="o-no"
				name="orgNo"
				required
				autocomplete="off"
				placeholder="NNNNNN-NNNN"
				value={values?.orgNo ?? ''}
				aria-invalid={!!errors.orgNo}
				aria-describedby={errors.orgNo ? 'err-orgNo' : undefined}
			/>
			{@render problem('orgNo')}
		</div>
		<div class="field">
			<label for="o-member">Första företrädarens medlemsnummer</label>
			<input
				id="o-member"
				name="memberNo"
				required
				inputmode="numeric"
				autocomplete="off"
				value={values?.memberNo ?? ''}
				aria-invalid={!!errors.memberNo}
				aria-describedby={errors.memberNo ? 'err-memberNo help-member' : 'help-member'}
			/>
			{@render problem('memberNo')}
			<span class="muted small" id="help-member">Personens nummer i Scoutnet. Personen behöver inte ha loggat in här än.</span>
		</div>
		<div class="field">
			<label for="o-reason">Anledning (krävs, minst 10 tecken)</label>
			<textarea
				id="o-reason"
				name="reason"
				rows="2"
				required
				maxlength="500"
				value={values?.reason ?? ''}
				aria-invalid={!!errors.reason}
				aria-describedby={errors.reason ? 'err-reason help-reason' : 'help-reason'}></textarea>
			{@render problem('reason')}
			<span class="muted small" id="help-reason">Sparas i händelseloggen och kan aldrig ändras. Skriv inte medlemsnummer.</span>
		</div>
		<div><button class="btn btn-primary">Lägg till organisationen</button></div>
		{#if Object.keys(errors).length}<p class="error-text" role="alert">Inget sparades. Rätta det som är markerat.</p>{/if}
	</form>
</section>

<style>
	.lead {
		margin: -8px 0 0;
		max-width: 760px;
	}
	section {
		max-width: 860px;
	}
	.n {
		font-weight: 600;
		font-size: 16px;
	}
	.rows {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	.rows li {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		align-items: center;
		padding: 8px 0;
		border-top: 1px solid var(--line);
	}
	.rows a {
		display: inline-flex;
		align-items: center;
		min-height: 48px;
		overflow-wrap: anywhere;
	}
	.small {
		font-size: 13px;
	}
	textarea {
		min-height: 64px;
	}
</style>
