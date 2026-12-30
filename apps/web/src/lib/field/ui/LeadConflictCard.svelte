<script lang="ts">
	/**
	 * One open conflict for a station lead: every report, and the choice between them, as on HQ's page
	 * (admin/[slug]/conflicts). The page owns `choice` and which version of the conflict is shown: from the
	 * first choice on it stays as it was, so nothing changes under the lead's finger.
	 */
	import { hhmm, useField } from '../app.svelte.ts';
	import type { LeadConflict } from '../protocol.ts';
	import type { ConflictChoice } from '../lead.ts';

	let {
		conflict: c,
		choice = $bindable(),
		changed,
		sending,
		problem,
		ondecide,
		onupdate
	}: {
		conflict: LeadConflict;
		choice: ConflictChoice | null;
		/** What is shown is no longer how it is. */
		changed: boolean;
		sending: boolean;
		/** Why the last try did not go through. */
		problem: string | null;
		ondecide: () => void;
		/** Show how it is now. */
		onupdate: () => void;
	} = $props();

	const app = useField();
	const uid = $props.id();
	const patrol = $derived(app.patrolById.get(c.patrolId));
	const station = $derived((app.pack?.myStationIds.length ?? 0) > 1 ? app.pack?.stations.find((s) => s.id === c.stationId) : undefined);
	const itemName = (id: string) => app.pack?.items.find((i) => i.id === id)?.name ?? 'Okänt moment';
	const names = (ids: string[]) => ids.map(itemName).join(', ');
	const val = (s: { points: number; stylePoints: number } | null, none: string) =>
		!s ? none : s.stylePoints ? `${s.points} + ${s.stylePoints}` : `${s.points}`;
	const byHq = $derived(names(c.items.filter((i) => i.decidedBy === 'hq').map((i) => i.itemId)));
	const showScore = $derived(c.decidedBefore || c.items.some((i) => i.apart));
	const picked = $derived(choice?.use === 'report' ? choice : null);
	const chosen = $derived(c.reports.find((r) => r.deviceId === picked?.deviceId));
	const ready = $derived(!!choice && (!chosen?.missing.length || !!picked?.rest));
	const label = $derived(choice?.use === 'current' ? 'Behåll nuvarande poäng' : choice?.use === 'none' ? 'Ta bort poängen' : 'Använd den här rapporten');
	/** Below a long list of reports it could end up off the screen. */
	const intoView = (el: HTMLElement) => el.scrollIntoView({ block: 'nearest' });
	const waiting = $derived(app.waiting(c.patrolId, c.stationId));
</script>

{#snippet values(list: { itemId: string; open: boolean; text: string; now: boolean; by?: string }[])}
	<dl>
		{#each list as v (v.itemId)}
			<div class:differs={v.open}>
				<dt>
					{itemName(v.itemId)}{#if v.by}<span class="by">{v.by}</span>{/if}
				</dt>
				<dd>
					{#if v.now}<span class="now">Gäller nu</span>{/if}
					{v.text}
				</dd>
			</div>
		{/each}
	</dl>
{/snippet}

{#snippet report(r: LeadConflict['reports'][number], id: string)}
	<div class="body" id="{id}-d">
		<span class="when">Rapporterade {hhmm(r.at)}{r.withdrawn ? ' · Har tagit tillbaka rapporten' : ''}</span>
		<div class:faded={r.withdrawn}>
			{@render values(
				c.items.map((it, n) => ({ itemId: it.itemId, open: it.open, text: val(r.values[n], 'Ej rapporterad'), now: r.counts[n] && !r.countsNow }))
			)}
		</div>
		{#if r.note}<p class="comment"><strong>Kommentar:</strong> {r.note}</p>{/if}
	</div>
{/snippet}

{#snippet who(r: LeadConflict['reports'][number], id: string)}
	<span class="name" id="{id}-n"
		>{r.by}{#if r.mine}<span class="mine">Din rapport</span>{/if}</span
	>
	{#if r.countsNow}<span class="now" id="{id}-g">Gäller nu</span>{/if}
{/snippet}

<article class="card" aria-labelledby="{uid}-h" data-testid="lead-conflict">
	<h2 id="{uid}-h">
		<span id="konflikt-{c.patrolId}" tabindex="-1"
			>{patrol ? `${patrol.number} ${patrol.name}` : 'Okänd patrull'}{station ? ` · ${station.code} ${station.name}` : ''}</span
		>
	</h2>
	<p class="when">Konflikt sedan {hhmm(c.at)}{c.decidedBefore ? ' · Poängen var redan avgjord, men en rapport har ändrats efteråt' : ''}</p>

	{#if c.hqOnly}
		<p class="hq" data-testid="hq-only">
			<strong>Ledningen avgör den här konflikten.</strong> De har redan bestämt poäng här{byHq && c.items.length > 1 ? `: ${byHq}` : ''}.
		</p>
	{/if}

	{#if showScore}
		<section class="report plain" aria-label="Nuvarande poäng" data-testid="current-score">
			<h3>Nuvarande poäng</h3>
			{@render values(
				c.items
					.filter((it) => c.decidedBefore || it.apart)
					.map((it) => ({
						itemId: it.itemId,
						open: it.open,
						text: val(it.score, 'Ingen poäng'),
						now: it.apart,
						by: it.decidedBy === 'lead' ? 'Bestämd av kontrollansvarig' : it.decidedBy ? 'Bestämd av ledningen' : undefined
					}))
			)}
		</section>
	{/if}

	{#if c.hqOnly}
		<ul>
			{#each c.reports as r (r.deviceId)}
				<li class="report plain" data-testid="lead-report">
					<div class="top">{@render who(r, `${uid}-${r.deviceId}`)}</div>
					{@render report(r, `${uid}-${r.deviceId}`)}
				</li>
			{/each}
		</ul>
	{:else}
		<form
			onsubmit={(e) => {
				e.preventDefault();
				if (ready && !sending) ondecide();
			}}
		>
			<fieldset>
				<legend>Vilken rapport gäller?</legend>
				{#each c.reports as r (r.deviceId)}
					{@const id = `${uid}-${r.deviceId}`}
					{#if r.withdrawn}
						<div class="report plain" data-testid="lead-report">
							<div class="top">{@render who(r, id)}</div>
							{@render report(r, id)}
						</div>
					{:else}
						<div class="report choice" data-testid="lead-report">
							<label class="top">
								<input
									type="radio"
									name="{uid}-use"
									aria-labelledby="{id}-n"
									aria-describedby="{r.countsNow ? `${id}-g ` : ''}{id}-d"
									checked={picked?.deviceId === r.deviceId}
									onchange={() => (choice = { use: 'report', deviceId: r.deviceId })}
								/>
								{@render who(r, id)}
							</label>
							{@render report(r, id)}
						</div>
					{/if}
				{/each}
				{#if c.decidedBefore}
					<label class="report line">
						<input type="radio" name="{uid}-use" checked={choice?.use === 'current'} onchange={() => (choice = { use: 'current' })} />
						Behåll nuvarande poäng
					</label>
					{#if c.items.some((it) => it.open && it.score)}
						<label class="report line">
							<input type="radio" name="{uid}-use" checked={choice?.use === 'none'} onchange={() => (choice = { use: 'none' })} />
							Ta bort poängen
						</label>
					{/if}
				{/if}
			</fieldset>

			{#if chosen?.missing.length}
				<fieldset data-testid="rest">
					<legend>{chosen.by} rapporterade inte {names(chosen.missing)}. Behåll poängen där?</legend>
					{#if chosen.partlyAgrees}<p class="when">En del av rapporterna stämmer överens, så den poängen kan vara rätt.</p>{/if}
					{#each [['keep', 'Ja, behåll'], ['drop', 'Nej, lämna utan poäng']] as const as [rest, text] (rest)}
						<label class="report line">
							<input type="radio" name="{uid}-rest" checked={picked?.rest === rest} onchange={() => picked && (choice = { ...picked, rest })} />
							{text}
						</label>
					{/each}
				</fieldset>
			{/if}

			{#if waiting}<p class="when">Din egen rapport om patrullen är inte skickad än. Den skickas först.</p>{/if}
			{#if problem}<p class="problem" role="alert" data-testid="lead-problem" {@attach intoView}>{problem}</p>{/if}
			<button class="act primary" disabled={!ready} aria-disabled={sending || undefined}>{sending ? 'Skickar…' : label}</button>
			<!-- Below everything that can be pressed, so that nothing moves when it comes. Always there, so that it is read out. -->
			<div role="status">
				{#if changed}
					<div class="notice">
						<p>Något har ändrats sedan du började välja.</p>
						<button type="button" class="act" onclick={onupdate}>Visa hur det är nu</button>
					</div>
				{/if}
			</div>
		</form>
	{/if}
	{#if c.reports.some((r) => r.mine && !r.withdrawn)}
		<a class="own" href="/f/{app.slug}/log?konflikt={c.patrolId}&kontroll={c.stationId}">Ta tillbaka eller kommentera din rapport</a>
	{/if}
</article>

<style>
	.card {
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--r-lg);
		padding: 14px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	h2 {
		font-size: 22px;
		overflow-wrap: anywhere;
	}
	h3 {
		font-size: 16px;
	}
	p {
		margin: 0;
		font-size: 15px;
	}
	.when,
	.by {
		font-size: 14px;
		color: var(--ink-2);
	}
	.by {
		display: block;
	}
	.hq,
	.notice {
		background: var(--tint);
		border-radius: 12px;
		padding: 10px 12px;
	}
	.notice {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	form,
	fieldset,
	ul {
		display: flex;
		flex-direction: column;
		gap: 10px;
		border: 0;
		margin: 0;
		padding: 0;
		min-width: 0;
		list-style: none;
	}
	legend {
		padding: 0;
		margin-bottom: 8px;
		font-weight: 800;
		font-size: 16px;
		overflow-wrap: anywhere;
	}
	.report {
		display: flex;
		flex-direction: column;
		gap: 4px;
		border: 1.5px solid var(--line-strong);
		border-radius: 12px;
		padding: 10px 12px;
		font-weight: 400;
		color: var(--ink);
	}
	label {
		cursor: pointer;
	}
	/* The whole card chooses the report, also the text, which can't be inside the label. */
	.choice {
		position: relative;
	}
	.choice label::after {
		content: '';
		position: absolute;
		inset: 0;
	}
	.choice input {
		position: relative;
		z-index: 1;
	}
	.report.plain {
		border-color: var(--line);
	}
	.report.line {
		flex-direction: row;
		align-items: center;
		gap: 12px;
		min-height: 56px;
		font-weight: 700;
		font-size: 16px;
	}
	.report:has(input:checked) {
		border-color: var(--brand);
		box-shadow: inset 0 0 0 1.5px var(--brand);
		background: var(--tint);
	}
	input {
		width: 24px;
		height: 24px;
		min-height: 0;
		margin: 0;
		flex: none;
		accent-color: var(--brand);
	}
	.top {
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 32px;
	}
	.name {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
		font-weight: 800;
		font-size: 17px;
	}
	.mine {
		display: block;
		font-weight: 700;
		font-size: 14px;
		color: var(--brand);
	}
	.now {
		display: inline-block;
		flex: none;
		font-size: 13px;
		font-weight: 800;
		border-radius: 999px;
		padding: 3px 9px;
		background: var(--ok-tint);
		color: var(--brand-2);
		white-space: nowrap;
	}
	.body {
		display: flex;
		flex-direction: column;
		gap: 4px;
	}
	.faded {
		opacity: 0.75;
	}
	dl {
		margin: 0;
		font-size: 16px;
	}
	dl div {
		display: flex;
		justify-content: space-between;
		gap: 12px;
		padding: 3px 0;
	}
	dt {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	dd {
		margin: 0;
		white-space: nowrap;
	}
	.differs dd {
		font-weight: 800;
	}
	.comment {
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.problem {
		background: var(--danger);
		color: #fff;
		font-weight: 700;
		border-radius: 12px;
		padding: 10px 12px;
	}
	.act {
		min-height: 56px;
		padding: 0 14px;
		border-radius: 12px;
		font-weight: 800;
		font-size: 17px;
		border: 1.5px solid var(--line-strong);
		background: var(--surface);
		color: var(--ink);
	}
	.act.primary {
		background: var(--brand);
		border-color: var(--brand);
		color: #fff;
	}
	.act.primary:disabled {
		background: var(--line);
		border-color: var(--line);
		color: var(--ink-2);
	}
	.own {
		display: flex;
		align-items: center;
		min-height: 48px;
		font-weight: 700;
		font-size: 15px;
	}
</style>
