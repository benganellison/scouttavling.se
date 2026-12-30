<script lang="ts">
	/**
	 * Tells the volunteer, on every page, that a report of theirs is in conflict. In the normal flow, so it
	 * covers nothing. The region is always there and only its content comes and goes: a screen reader then
	 * reads it out when it arrives, without focus moving. Behind a sheet only the link is inert.
	 */
	import Icon from './Icon.svelte';
	import { useField } from '../app.svelte.ts';
	const app = useField();
	const first = $derived(app.conflicts[0]);
	const patrol = $derived(first && app.patrolById.get(first.patrolId));
	const href = $derived(first && `/f/${app.slug}/log?konflikt=${first.patrolId}${first.stationId ? `&kontroll=${first.stationId}` : ''}`);
</script>

<div role="status" data-testid="conflict-banner">
	{#if first}
		<a {href} inert={app.modalOpen}>
			<Icon name="alert" />
			<span>
				{#if app.conflicts.length > 1}
					<strong>{app.conflicts.length} konflikter.</strong>
					{app.conflicts.every((c) => c.others?.length) ? 'Andra har rapporterat annat än du.' : 'Dina rapporter skiljer sig från andra poäng.'} Kontrollera att du
					rapporterade rätt patruller.
				{:else}
					<strong>Konflikt om {patrol ? `${patrol.number} ${patrol.name}` : 'en patrull'}.</strong> Kontrollera att du rapporterade rätt patrull.
				{/if}
			</span>
			<span class="go">Visa</span>
		</a>
	{/if}
</div>

<style>
	div {
		flex: none;
	}
	a {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 56px;
		padding: 8px 16px;
		background: #fde2de;
		border-bottom: 2px solid var(--danger);
		color: var(--ink);
		font-size: 15px;
		line-height: 1.35;
		text-decoration: none;
	}
	a :global(svg) {
		color: var(--danger);
		flex: none;
	}
	a:focus-visible {
		outline-color: var(--ink);
		outline-offset: -4px;
	}
	span:nth-child(2) {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.go {
		font-weight: 800;
		color: var(--danger);
		text-decoration: underline;
	}
</style>
