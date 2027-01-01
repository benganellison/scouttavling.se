<script lang="ts">
	import AuditList from '#lib/ui/admin/AuditList.svelte';
	import { showOrgNo } from '#lib/identityNumbers.ts';

	let { data } = $props();
	const o = $derived(data.organisation);
	const at = (d: Date) => d.toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Stockholm' });
</script>

<svelte:head><title>{o.name} · Plattformsadmin</title></svelte:head>

<a class="back" href="/site-admin/o">Organisationer</a>
<h1 class="sa-h1">{o.name}</h1>
<p class="muted">Organisationsnummer {showOrgNo(o.orgNo)} · tillagd {at(o.createdAt)}</p>

<section class="card sa-sec" aria-labelledby="h-rep">
	<h2 id="h-rep">Företrädare</h2>
	<ul class="rows" data-testid="representatives">
		{#each data.representatives as r (r.id)}
			<li>
				{#if r.name}
					<a href="/site-admin/u/{r.memberNo}"><strong>{r.name}</strong></a>
				{:else}
					<span class="pill pill-warn">Ingen har loggat in med numret</span>
				{/if}
				<span>Medlemsnr {r.memberNo}</span>
				<span class="muted small">Tillagd av {r.addedBy ?? 'någon vars konto är borttaget'} {at(r.addedAt)}</span>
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
	.small {
		font-size: 13px;
	}
	section {
		max-width: 860px;
	}
</style>
