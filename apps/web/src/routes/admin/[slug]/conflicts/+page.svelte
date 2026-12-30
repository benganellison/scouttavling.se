<script lang="ts">
	import { enhance } from '$app/forms';
	import { invalidateAll } from '$app/navigation';
	import { competitionLive, keepFresh, LiveStream } from '#lib/ui/live/liveStore.svelte.ts';

	let { data, form } = $props();

	new LiveStream(() => competitionLive(data.comp.slug));
	keepFresh(
		() => data.comp.slug,
		() => data.nextCheck
	);

	const val = (s: { points: number; stylePoints: number } | null, none = '–') => (!s ? none : s.stylePoints ? `${s.points} + ${s.stylePoints}` : `${s.points}`);
	const count = $derived(data.conflicts.length + data.parked.length);
	let heading = $state<HTMLElement>();
	type Conflict = (typeof data.conflicts)[number];
	/** The scores that make a conflict HQ's. Not all of them need be shown: one may have been removed. */
	const byUs = (c: Conflict) =>
		c.items
			.filter((it) => it.decidedBy === 'hq')
			.map((it) => it.name)
			.join(', ');
	/** A refused decision means the conflict changed: show how it is now. */
	const decide = () => {
		return async ({ update, result }: { update: () => Promise<void>; result: { type: string } }) => {
			await update();
			if (result.type === 'failure') await invalidateAll();
			// The buttons went with the conflict; the result is read out by itself.
			else heading?.focus();
		};
	};
</script>

<svelte:head><title>Konflikter · {data.comp.name}</title></svelte:head>

{#snippet ids(c: { id: string; seen: string })}
	<input type="hidden" name="id" value={c.id} />
	<input type="hidden" name="seen" value={c.seen} />
{/snippet}

<div class="page stack">
	<header class="stack tight">
		<h1 tabindex="-1" bind:this={heading}>Konflikter</h1>
		<p class="muted">
			När rapporter för samma patrull och kontroll skiljer sig åt skriver vi aldrig över tyst. Ofta gäller en av dem en annan patrull: jämför tiderna, och välj
			vilken rapport som gäller. Den som är kontrollansvarig kan avgöra konflikter på sin egen kontroll, men ni kan avgöra alla, när som helst.
		</p>
	</header>

	{#if form?.message}<p class="card msg" role="status">{form.message}</p>{/if}

	{#if count === 0}
		<div class="card empty">
			<h2>Inga öppna konflikter</h2>
			<p class="muted">Alla rapporter stämmer överens.</p>
		</div>
	{:else}
		<ul class="list">
			{#each data.conflicts as c (c.id)}
				<li class="card conflict" data-testid="conflict">
					<div class="top">
						<div class="stack tight">
							<strong class="title"><a href="/admin/{data.comp.slug}/patrol/{c.patrolNumber}">{c.patrol}</a> · {c.where}</strong>
							<span class="muted small">{c.time}{c.decidedBefore ? ' · Poängen var redan avgjord, men en rapport har ändrats efteråt' : ''}</span>
						</div>
						<div class="marks">
							{#if c.wait === 'waiting' || c.wait === 'late'}<span class="pill">Väntar på kontrollansvarig</span>{/if}
							{#if c.wait !== 'waiting'}<span class="pill pill-warn">Konflikt</span>{/if}
						</div>
					</div>
					<p class="wait small" data-testid="wait">
						{#if c.wait === 'hq'}
							Bara ledningen kan avgöra den här konflikten, för ni har redan bestämt poäng här{byUs(c) ? `: ${byUs(c)}` : ''}.
						{:else if c.wait === 'waiting'}
							Kontrollansvarig på kontrollen kan avgöra den. Ledningscentralen larmar {c.alarmTime} om den fortfarande är öppen.
						{:else if c.wait === 'late'}
							Den har varit öppen i mer än 15 minuter. Den som är kontrollansvarig kan fortfarande avgöra den, och det kan ni också.
						{:else}
							Ingen kontrollansvarig på kontrollen har kontakt just nu, så ni behöver avgöra den.
						{/if}
					</p>
					<div class="reports">
						{#if c.decidedBefore || c.items.some((it) => it.apart)}
							<section class="report" aria-label="Nuvarande poäng" data-testid="current-score">
								<h2>Nuvarande poäng</h2>
								<dl>
									{#each c.items.filter((it) => c.decidedBefore || it.apart) as it, n (n)}
										<div class:differs={it.open}>
											<dt>
												{it.name}{#if it.byHq}<span class="muted small by">Satt av ledningen</span>
												{:else if it.decidedBy}<span class="muted small by"
														>{it.decidedBy === 'lead' ? 'Bestämd av kontrollansvarig' : 'Bestämd av ledningen'}</span
													>{/if}
											</dt>
											<dd>
												{#if it.apart}<span class="pill pill-ok">Gäller nu</span>{/if}
												{val(it.score, 'Ingen poäng')}
											</dd>
										</div>
									{/each}
								</dl>
								{#if c.decidedBefore}<div class="row">
										<form method="POST" action="?/current" use:enhance={decide}>{@render ids(c)}<button class="btn">Behåll</button></form>
										{#if c.items.some((it) => it.open && it.score)}
											<form method="POST" action="?/none" use:enhance={decide}>{@render ids(c)}<button class="btn">Ta bort poängen</button></form>
										{/if}
									</div>{/if}
							</section>
						{/if}
						{#each c.reports as r (r.deviceId)}
							<section class="report" class:withdrawn={r.withdrawn} aria-label="Rapport från {r.name}" data-testid="report">
								<div class="head">
									<h2>{r.name}</h2>
									{#if r.countsNow}<span class="pill pill-ok">Gäller nu</span>{/if}
								</div>
								<span class="muted small">Rapporterade {r.time}{r.withdrawn ? ' · Har tagit tillbaka rapporten' : ''}</span>
								<dl>
									{#each c.items as it, n (n)}
										<div class:differs={it.open}>
											<dt>{it.name}</dt>
											<dd>
												{#if r.counts[n] && !r.countsNow}<span class="pill pill-ok">Gäller nu</span>{/if}
												{val(r.values[n], 'Ej rapporterad')}
											</dd>
										</div>
									{/each}
								</dl>
								{#if r.note}<p class="comment"><strong>Kommentar:</strong> {r.note}</p>{/if}
								{#if !r.withdrawn}
									<form method="POST" action="?/report" use:enhance={decide} class="stack tight">
										{@render ids(c)}
										<input type="hidden" name="deviceId" value={r.deviceId} />
										{#if r.missing.length}
											<fieldset>
												<legend>{r.name} rapporterade inte {r.missing.join(', ')}. Behåll poängen där?</legend>
												{#if r.partlyAgrees}<p class="muted small">En del av rapporterna stämmer överens, så den poängen kan vara rätt.</p>{/if}
												<label><input type="radio" name="rest" value="keep" required /> Ja, behåll</label>
												<label><input type="radio" name="rest" value="drop" required /> Nej, lämna utan poäng</label>
											</fieldset>
										{/if}
										<button class="btn btn-accent">Använd den här rapporten</button>
									</form>
								{/if}
							</section>
						{/each}
					</div>
				</li>
			{/each}
			{#each data.parked as c (c.id)}
				<li class="card conflict" data-testid="parked">
					<div class="top">
						<div class="stack tight">
							<strong class="title"><a href="/admin/{data.comp.slug}/patrol/{c.patrolNumber}">{c.patrol}</a> · {c.where}</strong>
							<span class="muted small">{c.time}{c.reason ? ` · ${c.reason}` : ''}</span>
						</div>
						{#if c.quarantined}<span class="pill pill-bad">Karantän</span>{:else}<span class="pill pill-warn">Konflikt</span>{/if}
					</div>
					<div class="vs">
						<div class="side">
							<span class="label">Nuvarande</span>
							<span class="v">{val(c.current)}</span>
							<span class="muted small">{c.current?.by ?? ''}</span>
						</div>
						<span class="arrow" aria-hidden="true">→</span>
						<div class="side new">
							<span class="label">Ny rapport</span>
							<span class="v">{val(c.incoming, 'Ångrad')}</span>
							<span class="muted small">{c.by ?? 'Okänd enhet'}</span>
						</div>
					</div>
					<div class="row">
						<form method="POST" action="?/discardParked" use:enhance={decide}>{@render ids(c)}<button class="btn">Behåll</button></form>
						<form method="POST" action="?/useParked" use:enhance={decide}>{@render ids(c)}<button class="btn btn-accent">Använd ny</button></form>
					</div>
				</li>
			{/each}
		</ul>
	{/if}
</div>

<style>
	.page {
		max-width: 900px;
	}
	.tight {
		gap: 4px;
	}
	h1 {
		font-size: 34px;
	}
	h2 {
		font-size: 20px;
	}
	.small {
		font-size: 13px;
	}
	.msg {
		margin: 0;
		font-weight: 700;
	}
	.empty p {
		margin: 6px 0 0;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.conflict {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.top {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		align-items: flex-start;
	}
	.marks {
		display: flex;
		flex-wrap: wrap;
		justify-content: flex-end;
		gap: 6px;
	}
	.wait {
		margin: 0;
	}
	.title a {
		color: var(--ink);
	}
	.reports {
		display: grid;
		grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
		gap: 12px;
	}
	.report {
		border: 1px solid var(--line);
		border-radius: 12px;
		padding: 14px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.head {
		display: flex;
		flex-wrap: wrap;
		justify-content: space-between;
		align-items: center;
		gap: 4px 8px;
	}
	.head h2 {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.comment {
		margin: 0;
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.report.withdrawn dl {
		opacity: 0.6;
	}
	dl {
		margin: 0 0 auto;
	}
	dl div {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		padding: 4px 0;
	}
	.by {
		display: block;
	}
	dd {
		margin: 0;
		white-space: nowrap;
	}
	.differs dd {
		font-weight: 800;
	}
	fieldset {
		border: 0;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	fieldset p {
		margin: 0;
	}
	legend {
		padding: 0;
		margin-bottom: 6px;
		font-weight: 700;
	}
	.vs {
		display: flex;
		align-items: stretch;
		gap: 12px;
		flex-wrap: wrap;
	}
	.side {
		flex: 1 1 180px;
		display: flex;
		flex-direction: column;
		gap: 2px;
		background: var(--tint);
		border-radius: var(--r-md);
		padding: 12px 14px;
	}
	.side.new {
		background: var(--warn-tint);
	}
	.v {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 30px;
	}
	.arrow {
		align-self: center;
		font-size: 22px;
		color: var(--ink-3);
	}
	form {
		margin: 0;
	}
</style>
