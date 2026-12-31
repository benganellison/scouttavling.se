<script lang="ts">
	/** Every open conflict at a station lead's station. The lead decides, with a connection (lead.ts). */
	import { afterNavigate } from '$app/navigation';
	import { page } from '$app/state';
	import { onMount, tick } from 'svelte';
	import { useField } from '#lib/field/app.svelte.ts';
	import { refusalText, type ConflictChoice } from '#lib/field/lead.ts';
	import type { LeadConflict } from '#lib/field/protocol.ts';
	import LeadConflictCard from '#lib/field/ui/LeadConflictCard.svelte';
	import SyncPill from '#lib/field/ui/SyncPill.svelte';
	import TabBar from '#lib/field/ui/TabBar.svelte';

	const app = useField();
	const base = `/f/${app.slug}`;

	/** What has been chosen, and the conflict as it was shown then. The server refuses a choice made on anything older. */
	let drafts = $state.raw<Record<string, { shown: LeadConflict; choice: ConflictChoice }>>({});
	let problems = $state.raw<Record<string, string>>({});
	let sending = $state<string | null>(null);
	/** About a conflict that is no longer in the list. */
	let result = $state<{ ok: boolean; text: string } | null>(null);
	let heading = $state<HTMLElement | null>(null);

	const without = <T,>(all: Record<string, T>, id: string) => Object.fromEntries(Object.entries(all).filter(([k]) => k !== id)) as Record<string, T>;
	const open = $derived(app.leadConflicts ?? []);
	const nameOf = (c: LeadConflict) => {
		const p = app.patrolById.get(c.patrolId);
		return p ? `${p.number} ${p.name}` : 'patrullen';
	};
	// A conflict that is over, or no longer this phone's to see, takes the half-made choice with it.
	$effect.pre(() => {
		const gone = Object.keys(drafts).filter((id) => id !== sending && !open.some((c) => c.id === id));
		if (!gone.length) return;
		const { shown } = drafts[gone[0]];
		for (const id of gone) {
			drafts = without(drafts, id);
			problems = without(problems, id);
		}
		if (!app.isLead) return;
		const over = app.patrolById.has(shown.patrolId) ? `Konflikten om ${nameOf(shown)} är över.` : 'Patrullen är borttagen ur tävlingen.';
		result = { ok: true, text: `${over} Ditt val behövs inte längre.` };
		const el = document.activeElement;
		void tick().then(() => !el?.isConnected && heading?.focus());
	});

	function choose(c: LeadConflict, choice: ConflictChoice | null) {
		if (sending || !choice) return;
		drafts = { ...drafts, [c.id]: { shown: drafts[c.id]?.shown ?? c, choice } };
		problems = without(problems, c.id);
	}
	/** The choice stays if the reports it was made on are the same. */
	function update(c: LeadConflict) {
		const d = drafts[c.id];
		drafts = d?.shown.seen === c.seen ? { ...drafts, [c.id]: { ...d, shown: c } } : without(drafts, c.id);
		problems = without(problems, c.id);
		void focusCard(c.patrolId);
	}
	async function focusCard(patrolId: string) {
		await tick();
		const el = document.getElementById(`konflikt-${patrolId}`);
		el?.closest('article')?.scrollIntoView({ block: 'start' });
		el?.focus({ preventScroll: true });
	}

	async function decide(id: string) {
		const d = drafts[id];
		if (!d || sending) return;
		sending = id;
		result = null;
		problems = without(problems, id);
		const r = await app.decide({ type: 'Decide', conflictId: id, seen: d.shown.seen, choice: d.choice });
		if (!r) {
			sending = null;
			return;
		}
		const now = app.leadConflicts?.find((c) => c.id === id);
		if (r.state === 'done') {
			result = { ok: true, text: `${nameOf(d.shown)}: ${r.message}` };
			drafts = without(drafts, id);
		} else {
			const text = refusalText(r, 'beslutet');
			// Refused, and this is how it is now: the choice was about something else.
			if (r.state === 'refused' && (!now || now.seen !== d.shown.seen)) drafts = without(drafts, id);
			if (now) problems = { ...problems, [id]: text };
			else result = { ok: false, text };
		}
		sending = null;
		await tick();
		if (!now || r.state === 'done') heading?.focus();
		else if (!document.activeElement || document.activeElement === document.body) void focusCard(now.patrolId);
	}

	/** The banner's link. */
	function showLinked() {
		const patrolId = page.url.searchParams.get('konflikt');
		if (patrolId) void focusCard(patrolId);
	}
	afterNavigate(showLinked);
	onMount(showLinked);
</script>

<div class="screen">
	<header>
		<div class="top">
			<span class="sub"
				>{app.station?.code} · {app.station?.name}{#if app.isLead}<span class="lead">Kontrollansvarig</span>{/if}</span
			>
			<SyncPill />
		</div>
		<h1 tabindex="-1" bind:this={heading}>Konflikter</h1>
	</header>
	<main>
		<div role="status" data-testid="lead-result">
			{#if result?.ok}<p class="result">{result.text}</p>{/if}
			{#if app.isLead}
				<p class="count">
					{open.length ? `${open.length} ${open.length === 1 ? 'öppen konflikt' : 'öppna konflikter'} på din kontroll` : 'Inga öppna konflikter.'}
				</p>
			{/if}
		</div>
		{#if result && !result.ok}<p class="result bad" role="alert" data-testid="lead-problem">{result.text}</p>{/if}
		{#if app.isLead}
			{#if open.length}
				<p class="help">
					Ofta gäller en av rapporterna en annan patrull: jämför tiderna, och välj vilken rapport som gäller. Du behöver täckning för att avgöra.
				</p>
				{#each open as c (c.id)}
					{@const d = drafts[c.id]}
					<LeadConflictCard
						conflict={d?.shown ?? c}
						bind:choice={() => d?.choice ?? null, (v) => choose(c, v)}
						changed={!!d && sending !== c.id && JSON.stringify(d.shown) !== JSON.stringify(c)}
						sending={sending === c.id}
						problem={problems[c.id] ?? null}
						ondecide={() => decide(c.id)}
						onupdate={() => update(c)}
					/>
				{/each}
			{/if}
		{:else}
			<p class="help">Du är inte kontrollansvarig, så du kan inte avgöra konflikter. Konflikter om dina egna rapporter finns i loggen.</p>
			<a class="to-log" href="{base}/log">Till loggen</a>
		{/if}
	</main>
	<TabBar />
</div>

<style>
	.screen {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	header {
		padding: 14px 16px 10px;
	}
	.top {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 8px;
	}
	.sub {
		min-width: 0;
		font-size: 14px;
		font-weight: 700;
		color: var(--ink-2);
	}
	.lead {
		display: block;
		color: var(--brand);
	}
	h1 {
		margin-top: 6px;
		font-size: 30px;
		font-weight: 800;
	}
	main {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 4px 16px 16px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	main > :global(*) {
		flex: none;
	}
	p {
		margin: 0;
		font-size: 15px;
	}
	.count {
		font-weight: 700;
	}
	.help {
		color: var(--ink-2);
	}
	.result {
		background: var(--ok-tint);
		color: var(--brand-2);
		font-weight: 700;
		border-radius: 12px;
		padding: 10px 12px;
		margin-bottom: 8px;
	}
	.result.bad {
		background: var(--danger);
		color: #fff;
		margin: 0;
	}
	.to-log {
		display: flex;
		align-items: center;
		justify-content: center;
		min-height: 56px;
		border-radius: 12px;
		border: 1.5px solid var(--line-strong);
		background: var(--surface);
		color: var(--ink);
		font-weight: 800;
		text-decoration: none;
	}
</style>
