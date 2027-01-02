<script lang="ts">
	import CorrectOrganisation from '#lib/ui/admin/CorrectOrganisation.svelte';
	import AuditList from '#lib/ui/admin/AuditList.svelte';
	import RepresentativesPanel from '#lib/ui/admin/RepresentativesPanel.svelte';
	import StatusPill from '#lib/ui/admin/StatusPill.svelte';
	import { dateRange } from '#lib/ui/admin/format.ts';
	import { showOrgNo } from '#lib/identityNumbers.ts';

	let { data, form } = $props();
	const o = $derived(data.organisation);
	const aboutRepresentatives = $derived(form && !('section' in form) ? form : null);
	const at = (d: Date) => d.toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Stockholm' });
</script>

<svelte:head><title>{o.name} · Plattformsadmin</title></svelte:head>

<a class="back" href="/site-admin/o">Organisationer</a>
<h1 class="sa-h1">{o.name}</h1>
<p class="muted">Organisationsnummer {showOrgNo(o.orgNo)} · tillagd {at(o.createdAt)}</p>

<CorrectOrganisation organisation={o} {form} />

{#if o.stoppedAt}
	<p class="nobody" data-testid="stopped">
		<strong>Organisationen är stoppad sedan {at(o.stoppedAt)}.</strong>
		Den går inte att välja för nya tävlingar och serier. Det den redan äger fungerar som förut.
	</p>
{/if}
{#if o.whyNobodyCanAct}
	<p class="nobody" data-testid="nobody">
		<strong>Ingen kan företräda organisationen just nu.</strong>
		{o.whyNobodyCanAct === 'suspended' ? 'Alla företrädare som har loggat in är avstängda.' : 'Ingen av företrädarna har loggat in än.'}
	</p>
{/if}

<section class="card sa-sec" aria-labelledby="h-rep">
	<h2 id="h-rep">Företrädare</h2>
	<RepresentativesPanel representatives={data.representatives} form={aboutRepresentatives} siteAdmin />
</section>

<section class="card sa-sec" aria-labelledby="h-owned" data-testid="owned">
	<h2 id="h-owned">Tävlingar och serier</h2>
	{#if data.owned.competitions.length + data.owned.series.length === 0}<p class="muted">Inga än.</p>{/if}
	<ul class="rows" hidden={data.owned.competitions.length + data.owned.series.length === 0}>
		{#each data.owned.series as s (s.slug)}
			<li><a href="/site-admin/s/{s.slug}"><strong>{s.name}</strong></a><span class="muted small">Tävlingsserie</span></li>
		{/each}
		{#each data.owned.competitions as c (c.slug)}
			<li>
				<a href="/site-admin/c/{c.slug}"><strong>{c.name}</strong></a>
				<StatusPill status={c.status} />
				<span class="muted small">{dateRange(c.startDate, c.endDate)}</span>
			</li>
		{/each}
	</ul>
</section>

<section class="card sa-sec" aria-labelledby="h-log">
	<h2 id="h-log">Händelselogg</h2>
	<AuditList rows={data.audit} />
</section>

<style>
	.back,
	.rows a {
		display: inline-flex;
		align-items: center;
		min-height: 48px;
	}
	.back {
		font-weight: 700;
	}
	.sa-h1 {
		overflow-wrap: anywhere;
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
		overflow-wrap: anywhere;
	}
	.nobody {
		margin: 0;
		padding: 12px 16px;
		background: var(--tint);
		border-left: 4px solid var(--orange);
		border-radius: var(--r-sm);
		max-width: 860px;
	}
	.small {
		font-size: 13px;
	}
	section {
		max-width: 860px;
	}
</style>
