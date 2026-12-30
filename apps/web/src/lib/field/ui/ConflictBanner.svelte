<script lang="ts">
	/**
	 * Tells the volunteer, on every page, that a report of theirs is in conflict, and a station lead about
	 * every open conflict at the station. In the normal flow, so it covers nothing. The region is always
	 * there and only its content comes and goes: a screen reader then reads it out when it arrives, without
	 * focus moving. Behind a sheet only the link is inert.
	 *
	 * While a score is being entered it stays as it was when the page opened (lead.ts, bannerNow): if it
	 * came or went, the number pad would move and a tap could hit the wrong number.
	 */
	import { untrack } from 'svelte';
	import { page } from '$app/state';
	import Icon from './Icon.svelte';
	import { useField } from '../app.svelte.ts';
	import { bannerNow } from '../lead.ts';
	const app = useField();
	const still = $derived(page.route.id === '/f/[slug]/score/[nr]' || page.route.id === '/f/[slug]/correct/[nr]');
	/** That page shows them all, and says itself when there is a new one. */
	const listed = $derived(page.route.id === '/f/[slug]/conflicts' && app.isLead);
	let shown = $state.raw(app.banner);
	let region = $state<HTMLElement | null>(null);
	let height = $state(0);
	$effect.pre(() => {
		const next = bannerNow(
			untrack(() => shown),
			app.banner,
			{ still, isLead: app.isLead }
		);
		if (next?.about === 'lost' && untrack(() => shown?.about) !== 'lost') height = untrack(() => region)?.getBoundingClientRect().height ?? 0;
		shown = next;
	});
	const patrol = $derived(shown?.patrolId ? app.patrolById.get(shown.patrolId) : undefined);
	const href = $derived.by(() => {
		if (!shown?.patrolId) return `/f/${app.slug}`;
		return `/f/${app.slug}/${shown.about === 'station' ? 'conflicts' : 'log'}?konflikt=${shown.patrolId}${shown.stationId ? `&kontroll=${shown.stationId}` : ''}`;
	});
</script>

<div role="status" data-testid="conflict-banner" bind:this={region}>
	{#if shown?.about === 'lost'}
		<p style:min-height="{height}px">Du är inte längre kontrollansvarig.</p>
	{:else if shown && !listed}
		<a {href} inert={app.modalOpen}>
			<Icon name="alert" />
			<span>
				{#if shown.count > 1}<strong>{shown.count} konflikter{shown.about === 'station' ? ' på din kontroll' : ''}.</strong>
				{:else}<strong>Konflikt om {patrol ? `${patrol.number} ${patrol.name}` : 'en patrull'}.</strong>{/if}
				{#if shown.about === 'station'}
					{#if shown.hq === 0}
						{shown.count > 1 ? 'Avgör vilka rapporter som gäller.' : 'Avgör vilken rapport som gäller.'}
					{:else if shown.hq === shown.count}
						{shown.count > 1 ? 'Ledningen avgör dem.' : 'Ledningen avgör den.'}
					{:else}
						Avgör vilka rapporter som gäller. Ledningen avgör {shown.hq} av dem.
					{/if}
				{:else if shown.count > 1}
					{shown.differ ? 'Andra har rapporterat annat än du.' : 'Dina rapporter skiljer sig från andra poäng.'} Kontrollera att du rapporterade rätt patruller.
				{:else}
					Kontrollera att du rapporterade rätt patrull.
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
	a,
	p {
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
	p {
		margin: 0;
		box-sizing: border-box;
		background: var(--tint);
		border-color: var(--line-strong);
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
