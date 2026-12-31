<script lang="ts">
	/**
	 * Tells the volunteer that a patrol they have reported is removed, on every page until it is dismissed: the
	 * patrol itself is no longer anywhere on the phone. Like ConflictBanner it is in the normal flow, and its
	 * region is always there. Not while a score is being entered, since the number pad would move.
	 *
	 * The start & finish desk has no log, so what the server refused about such a patrol is shown here.
	 */
	import { page } from '$app/state';
	import { PATROL_STATUS_LABEL } from '#lib/ui/patrols/labels.ts';
	import { listed } from '#lib/words.ts';
	import Icon from './Icon.svelte';
	import { useField } from '../app.svelte.ts';

	const app = useField();
	const still = $derived(page.route.id === '/f/[slug]/score/[nr]' || page.route.id === '/f/[slug]/correct/[nr]');
	const desk = $derived(app.grant?.role === 'startfinish');
	const notice = $derived(app.removedNotice);
	const refused = $derived(desk ? app.gone.filter((g) => g.problem || g.review) : []);
	let region = $state<HTMLElement | null>(null);

	const which = $derived.by(() => {
		if (!notice) return '';
		const numbers = notice.patrols.flatMap((p) => p.number ?? []).map(String);
		const unknown = notice.patrols.length - numbers.length;
		if (!numbers.length) return unknown === 1 ? 'En patrull' : `${unknown} patruller`;
		const all = unknown ? [...numbers, `${unknown} till`] : numbers;
		return `Patrull ${listed(all)}`;
	});
	const saved = $derived(
		(notice?.reports ?? 0) > 1 ? (desk ? 'Ändringarna är sparade.' : 'Dina rapporter är sparade.') : desk ? 'Ändringen är sparad.' : 'Din rapport är sparad.'
	);

	async function dismiss(work: Promise<void>) {
		region?.focus();
		await work;
	}
</script>

<div role="status" tabindex="-1" data-testid="removed-notice" bind:this={region} inert={app.modalOpen}>
	{#if !still}
		{#if notice}
			<div class="notice">
				<Icon name="alert" />
				<p>
					<strong>{which} är {notice.patrols.length > 1 ? 'borttagna' : 'borttagen'} ur tävlingen.</strong>
					{saved} Kontakta tävlingsledningen om det är fel.
				</p>
				<button type="button" onclick={() => dismiss(app.dismissRemoved())}>OK</button>
			</div>
		{/if}
		{#each refused as g (g.patrolId)}
			<div class="notice">
				<Icon name="alert" />
				<p>
					<strong>{g.number === null ? 'En patrull' : `Patrull ${g.number}`} finns inte kvar.</strong>
					{g.status ? `Statusen ${PATROL_STATUS_LABEL[g.status]} är inte sparad` : 'Ändringen är inte sparad'}{g.problem ? `: ${g.problem}` : '.'}
				</p>
				<button type="button" onclick={() => dismiss(app.dismissGone(g.patrolId))}>OK</button>
			</div>
		{/each}
	{/if}
</div>

<style>
	[role='status'] {
		flex: none;
	}
	[role='status']:focus {
		outline: none;
	}
	.notice {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 56px;
		padding: 8px 16px;
		background: var(--warn-tint);
		border-bottom: 2px solid var(--orange);
		color: var(--ink);
		font-size: 15px;
		line-height: 1.35;
	}
	.notice :global(svg) {
		flex: none;
		color: var(--warn-ink);
	}
	p {
		flex: 1;
		min-width: 0;
		margin: 0;
		overflow-wrap: anywhere;
	}
	button {
		flex: none;
		min-width: 64px;
		min-height: 56px;
		border-radius: 12px;
		border: 1.5px solid var(--line-strong);
		background: var(--surface);
		color: var(--ink);
		font-size: 16px;
		font-weight: 800;
	}
</style>
