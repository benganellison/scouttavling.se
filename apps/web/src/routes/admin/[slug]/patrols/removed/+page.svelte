<script lang="ts">
	import '#lib/ui/patrols/prep.css';
	import { enhance } from '$app/forms';
	import RemovalNotice from '#lib/ui/patrols/RemovalNotice.svelte';
	import StatusPill from '#lib/ui/patrols/StatusPill.svelte';
	import { counted, removedText } from '#lib/ui/patrols/removal.ts';
	import { fullName } from '#lib/patrolLeader.ts';

	let { data, form } = $props();

	const list = $derived(`/admin/${data.competition.slug}/patrols`);
	/** The patrol or member whose permanent deletion is being confirmed. */
	let deleting = $state('');
	type Patrol = (typeof data.patrols)[number];

	const and = (parts: string[]) => new Intl.ListFormat('sv').format(parts);
	const contents = (p: Patrol) =>
		and([
			counted(p.members.length, 'medlem', 'medlemmar'),
			'kontaktpersonens uppgifter',
			counted(p.scores, 'registrerad poäng', 'registrerade poäng'),
			counted(p.reports, 'rapport', 'rapporter')
		]);
</script>

<svelte:head><title>Borttagna · {data.competition.name}</title></svelte:head>

{#snippet restore(action: string, id: string, name: string)}
	<form method="POST" action="?/{action}" use:enhance>
		<input type="hidden" name="id" value={id} />
		<button class="btn btn-sm" aria-label="Återställ {name}">Återställ</button>
	</form>
{/snippet}

{#snippet askDelete(id: string, name: string)}
	{#if data.mayDelete && deleting !== id}
		<button type="button" class="btn btn-ghost btn-sm" onclick={() => (deleting = id)} aria-label="Radera {name} permanent">Radera permanent…</button>
	{/if}
{/snippet}

{#snippet confirmDelete(action: string, id: string, name: string, what: string)}
	{#if deleting === id}
		<div class="confirm" role="group" aria-label="Radera {name} permanent">
			<p>{what} <strong>Det går inte att ångra.</strong> I säkerhetskopiorna finns uppgifterna kvar i högst åtta veckor.</p>
			<form
				method="POST"
				action="?/{action}"
				class="row"
				use:enhance={() =>
					async ({ update }) => {
						await update();
						deleting = '';
					}}
			>
				<input type="hidden" name="id" value={id} />
				<button class="btn btn-sm btn-danger">Ja, radera permanent</button>
				<!-- svelte-ignore a11y_autofocus -->
				<button type="button" class="btn btn-ghost btn-sm" autofocus onclick={() => (deleting = '')}>Avbryt</button>
			</form>
		</div>
	{/if}
{/snippet}

<div class="prep narrow">
	<header class="prep-head">
		<div>
			<a class="back" href={list}>← Patruller</a>
			<h1>Borttagna</h1>
			<p>Det som är borttaget syns inte i listor, resultat eller på telefoner, men kan återställas här.</p>
			{#if data.closed && data.patrols.length}<p>Tävlingen är avslutad. Att återställa en patrull ändrar slutresultatet.</p>{/if}
			{#if data.patrols.length || data.members.length}
				<p data-testid="kept-until">
					Uppgifterna finns kvar tills en ägare tar bort tävlingens personuppgifter. Det görs för hand efter tävlingen.
					{#if data.mayDelete}Har någon bett om att bli raderad tidigare? Använd Radera permanent.{/if}
				</p>
			{/if}
			{#if !data.mayDelete && (data.patrols.length || data.members.length)}<p>Bara tävlingens ägare kan radera permanent.</p>{/if}
		</div>
	</header>

	<RemovalNotice answer={form?.removal} />

	<section class="card stack" aria-labelledby="h-patrols">
		<h2 id="h-patrols">Patruller</h2>
		{#each data.patrols as p (p.id)}
			{@const name = `patrull ${p.number} ${p.name}`}
			<article class="item" aria-label="Patrull {p.number} {p.name}">
				<div class="top">
					<div class="what">
						<h3><span class="num">{p.number}</span> {p.name}</h3>
						<span class="muted"
							>{[p.track, p.troop, counted(p.scores, 'registrerad poäng', 'registrerade poäng'), counted(p.reports, 'rapport', 'rapporter')]
								.filter(Boolean)
								.join(' · ')}</span
						>
						<span class="muted">Borttagen {removedText(p)}</span>
						<span><StatusPill status={p.status} /></span>
					</div>
					<div class="row">
						{@render restore('restorePatrol', p.id, name)}
						{@render askDelete(p.id, name)}
					</div>
				</div>
				{@render confirmDelete(
					'deletePatrol',
					p.id,
					name,
					`Patrull ${p.number} ${p.name} raderas med ${contents(p)}. Patrullens länkar slutar gälla för alltid, och numret ${p.number} används inte igen.`
				)}
				{#if p.members.length}
					<details>
						<summary>{counted(p.members.length, 'medlem', 'medlemmar')}</summary>
						<ul>
							{#each p.members as m (m.id)}
								<li class="item">
									<div class="top">
										<span class="what">
											{fullName(m)}{m.isLeader ? ' (patrulledare)' : ''}
											{#if m.removedAt}<span class="muted">Togs bort före patrullen och återställs inte med den</span>{/if}
										</span>
										{@render askDelete(m.id, fullName(m))}
									</div>
									{@render confirmDelete(
										'deleteMember',
										m.id,
										fullName(m),
										`${fullName(m)} raderas ur patrullen${m.contactGoes ? ', och patrullens kontaktuppgifter raderas också' : ''}. Patrullens poäng och funktionärernas kommentarer finns kvar.${m.contactGoes ? '' : ` Det gör också kontaktuppgifterna. Gäller de ${fullName(m)}? Återställ patrullen och ändra dem i dess formulär först.`}`
									)}
								</li>
							{/each}
						</ul>
					</details>
				{/if}
			</article>
		{:else}
			<p class="muted">Inga borttagna patruller.</p>
		{/each}
	</section>

	<section class="card stack" aria-labelledby="h-members">
		<h2 id="h-members">Medlemmar</h2>
		{#each data.members as m (m.id)}
			<article class="item" aria-label={fullName(m)}>
				<div class="top">
					<div class="what">
						<h3>{fullName(m)}</h3>
						<span class="muted">Patrull <a href="{list}/{m.patrolNumber}/edit">{m.patrolNumber} {m.patrolName}</a></span>
						<span class="muted">Borttagen {removedText(m)}</span>
					</div>
					<div class="row">
						{@render restore('restoreMembers', m.id, fullName(m))}
						{@render askDelete(m.id, fullName(m))}
					</div>
				</div>
				{@render confirmDelete(
					'deleteMember',
					m.id,
					fullName(m),
					`${fullName(m)} raderas ur patrull ${m.patrolNumber} ${m.patrolName}. Patrullens poäng, funktionärernas kommentarer och kontaktuppgifterna finns kvar. Gäller kontaktuppgifterna ${fullName(m)}? Ändra dem i patrullens formulär.`
				)}
			</article>
		{:else}
			<p class="muted">Inga borttagna medlemmar.</p>
		{/each}
	</section>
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
	h2 {
		font-size: 19px;
	}
	h3 {
		font-size: 17px;
		overflow-wrap: anywhere;
	}
	.card > p,
	.confirm p {
		margin: 0;
	}
	.item {
		display: flex;
		flex-direction: column;
		gap: 10px;
		padding-top: 12px;
		border-top: 1px solid var(--line);
	}
	.top {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 10px 16px;
	}
	.what {
		display: flex;
		flex-direction: column;
		gap: 2px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	summary {
		cursor: pointer;
		font-weight: 700;
		padding: 10px 0;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.confirm {
		display: flex;
		flex-direction: column;
		gap: 10px;
		background: var(--danger-tint);
		border-radius: 14px;
		padding: 12px 16px;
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
