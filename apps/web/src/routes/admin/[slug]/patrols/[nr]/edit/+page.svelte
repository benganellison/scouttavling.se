<script lang="ts">
	import '#lib/ui/patrols/prep.css';
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import RemovalNotice from '#lib/ui/patrols/RemovalNotice.svelte';
	import { fullName } from '#lib/patrolLeader.ts';
	import { counted, removedText, type RemovalAnswer } from '#lib/ui/patrols/removal.ts';
	import PatrolForm from '#lib/ui/patrols/PatrolForm.svelte';
	import type { PatrolFormData } from '#lib/ui/patrols/labels.ts';

	let { data, form } = $props();

	let confirmOpen = $state(false);
	/** Kept here and not in `form`, which has what the organiser typed when a save was refused. */
	let answer = $state<RemovalAnswer>();
	const initial = $derived<PatrolFormData>((form?.values as PatrolFormData | undefined) ?? data.patrol);
	const list = $derived(`/admin/${data.competition.slug}/patrols`);
</script>

<svelte:head><title>{data.patrol.number} {data.patrol.name} · {data.competition.name}</title></svelte:head>

<div class="prep narrow">
	<header class="prep-head">
		<div>
			<a class="back" href={list}>← Patruller</a>
			<h1><span class="nr">{data.patrol.number}</span> {data.patrol.name}</h1>
		</div>
	</header>

	<PatrolForm {initial} tracks={data.tracks} errors={form?.errors ?? {}} submitLabel="Spara ändringar" cancelHref={list} stored={data.patrol.members} />

	<RemovalNotice {answer} />
	{#if data.removedMembers.length}
		<section class="card stack" aria-labelledby="gone">
			<h2 id="gone">Borttagna medlemmar</h2>
			<ul class="gone">
				{#each data.removedMembers as m (m.id)}
					<li>
						<span><strong>{fullName(m)}</strong> <span class="muted">Borttagen {removedText(m)}</span></span>
						<form
							method="POST"
							action="?/restoreMembers"
							use:enhance={() =>
								async ({ result, update }) => {
									if (result.type !== 'success' && result.type !== 'failure') return update();
									answer = result.data?.removal as RemovalAnswer;
									await invalidateAll();
								}}
						>
							<input type="hidden" name="id" value={m.id} />
							<button class="btn btn-sm" aria-label="Återställ {fullName(m)}">Återställ</button>
						</form>
					</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if data.mayRestore}
		<section class="card danger stack" aria-labelledby="del">
			<h2 id="del">Ta bort patrullen</h2>
			<p class="muted">
				Har patrullen lämnat återbud? Ändra hellre status till Återbud. Ta bort en patrull som inte skulle ha funnits, till exempel en dubblett.
			</p>
			<p class="muted">
				Patrullen{data.scoreCount ? `, med ${counted(data.scoreCount, 'registrerad poäng', 'registrerade poäng')},` : ''} försvinner från listor, resultat och telefoner,
				och dess länkar slutar fungera. Allt sparas och kan återställas under <a href="{list}/removed">Borttagna</a>.{data.closed
					? ' Tävlingen är avslutad: slutresultatet ändras.'
					: ''}
			</p>
			<p class="muted" data-testid="kept-until">
				Uppgifterna finns kvar tills en ägare tar bort tävlingens personuppgifter. Det görs för hand efter tävlingen. Har någon bett om att bli raderad tidigare
				kan en ägare radera permanent under Borttagna.
			</p>
			{#if !confirmOpen}
				<div><button type="button" class="btn" onclick={() => (confirmOpen = true)}>Ta bort patrull…</button></div>
			{:else}
				<form method="POST" action="?/delete" class="row">
					<button class="btn btn-danger">Ja, ta bort {data.patrol.name}</button>
					<!-- svelte-ignore a11y_autofocus -->
					<button type="button" class="btn btn-ghost" autofocus onclick={() => (confirmOpen = false)}>Avbryt</button>
				</form>
			{/if}
		</section>
	{/if}
</div>

<style>
	.narrow {
		max-width: 960px;
	}
	.back {
		font-weight: 700;
		text-decoration: none;
		font-size: 14px;
	}
	.nr {
		background: var(--ink);
		color: #fff;
		border-radius: 12px;
		padding: 2px 10px;
	}
	.gone {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.gone li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 6px 12px;
	}
	.gone li > span {
		overflow-wrap: anywhere;
	}
	h2 {
		font-size: 19px;
	}
	.danger p {
		margin: 0;
	}
	.btn-danger {
		background: var(--danger);
		border-color: var(--danger);
		color: #fff;
	}
	.btn-danger:hover {
		color: #fff;
		background: #8f1c13;
	}
</style>
