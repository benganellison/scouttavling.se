<script lang="ts">
	/**
	 * "Rätta poängen": a station lead changes or removes a score. It is a decision, not a report, and needs
	 * a connection. One score item at a time, since each is a decision of its own.
	 */
	import { page } from '$app/state';
	import { isScorable } from '@scouttavling/domain';
	import { tick } from 'svelte';
	import { hhmm, shortTroop, useField, type PackItem } from '#lib/field/app.svelte.ts';
	import type { ServerScore } from '#lib/field/db.ts';
	import { refusalText } from '#lib/field/lead.ts';
	import { patrolOnPage } from '#lib/field/patrolOnPage.svelte.ts';
	import type { LeadConflict } from '#lib/field/protocol.ts';
	import Icon from '#lib/field/ui/Icon.svelte';
	import ItemInput from '#lib/field/ui/ItemInput.svelte';
	import PatrolMissing from '#lib/field/ui/PatrolMissing.svelte';

	const app = useField();
	const base = `/f/${app.slug}`;
	const onPage = patrolOnPage(app, () => Number(page.params.nr));
	const patrol = $derived(onPage.patrol);
	const scores = $derived(patrol ? app.leadScores(patrol.id) : []);
	const conflict = $derived(app.leadConflicts?.find((c) => c.patrolId === patrol?.id && c.stationId === app.stationId));
	const styleOn = $derived(app.items.some((i) => i.styleEnabled));

	/**
	 * What is being changed, and the page as it was when the lead started: that is what the correction is
	 * about, whatever the phone has fetched since. The server refuses it if the score has changed, or if
	 * other reports are in conflict about it. What is on the screen stays as well, so that nothing moves
	 * above the number pad: `linked` is the conflict that the link at the top is about. After a refusal the
	 * rest is as it was fetched then.
	 */
	let editing = $state.raw<{ itemId: string; remove: boolean; scores: typeof scores; conflict: typeof conflict; linked: typeof conflict } | null>(null);
	const rows = $derived(editing?.scores ?? scores);
	const linked = $derived(editing ? editing.linked : conflict);
	/** Came while the lead was entering the score. */
	const arrived = $derived(editing?.conflict && editing.conflict.seen !== editing.linked?.seen ? editing.conflict : null);
	let value = $state<number | null>(null);
	let style = $state<number | null>(null);
	let sending = $state(false);
	let result = $state<{ ok: boolean; text: string } | null>(null);
	let heading = $state<HTMLElement | null>(null);

	// No longer a lead, or HQ has decided the score meanwhile: there is nothing left to do here.
	$effect.pre(() => {
		const e = editing;
		if (e && !sending && scores.find((s) => s.item.id === e.itemId)?.can !== 'correct') {
			editing = null;
			void tick().then(focusIfLost);
		}
	});
	function focusIfLost() {
		if (!document.activeElement || document.activeElement === document.body) heading?.focus();
	}

	const text = (s: ServerScore, it: PackItem) =>
		s.state !== 'active' ? 'Ingen poäng' : !isScorable(it.mode) ? 'Incheckad' : styleOn && it.styleEnabled ? `${s.points} + ${s.stylePoints}` : `${s.points}`;
	const by = (s: ServerScore) => {
		const decided = s.decidedBy && `Bestämd av ${s.decidedBy === 'lead' ? 'kontrollansvarig' : 'ledningen'}`;
		return [s.state === 'active' && `${s.by} ${hhmm(s.at)}`, decided].filter(Boolean).join(' · ');
	};

	const reportsIn = (c: LeadConflict, itemId: string) => {
		const n = c.items.findIndex((i) => i.itemId === itemId);
		return c.reports.flatMap((r) => {
			const s = r.withdrawn ? null : r.values[n];
			return s ? [`${r.by} ${s.stylePoints ? `${s.points} + ${s.stylePoints}` : s.points}`] : [];
		});
	};

	async function start(itemId: string, remove: boolean) {
		editing = { itemId, remove, scores, conflict, linked: conflict };
		value = null;
		style = null;
		result = null;
		await tick();
		document.getElementById(`edit-${itemId}`)?.focus();
	}
	async function cancel(itemId: string) {
		if (sending) return;
		editing = null;
		result = null;
		await tick();
		document.getElementById(`start-${itemId}`)?.focus();
	}
	const ready = (it: PackItem) => !isScorable(it.mode) || (value !== null && (!it.styleEnabled || style !== null));

	async function send(it: PackItem, shown: ServerScore) {
		if (!editing || !patrol || sending || (!editing.remove && !ready(it))) return;
		sending = true;
		result = null;
		const at = { patrolId: patrol.id, itemId: it.id, baseVersion: shown.version, seen: editing.conflict?.seen ?? null };
		const r = await app.decide(
			editing.remove
				? { type: 'Remove', ...at }
				: { type: 'Correct', ...at, value: isScorable(it.mode) ? value! : 0, style: it.styleEnabled && isScorable(it.mode) ? style : null }
		);
		if (r?.state === 'done') {
			editing = null;
			result = { ok: true, text: r.message };
		} else if (r) {
			result = { ok: false, text: refusalText(r, 'rättningen') };
			// Now the lead sees the score and the reports as they are; what was typed stays, and is about them from here on.
			if (r.state === 'refused' && editing) editing = { ...editing, scores, conflict };
		}
		sending = false;
		await tick();
		if (r?.state === 'done') heading?.focus();
		else focusIfLost();
	}
</script>

{#if !patrol}
	<PatrolMissing nr={page.params.nr} gone={!!onPage.gone} back="{base}/log">
		{#if result}<p data-testid="lead-problem">{result.text}</p>{/if}
	</PatrolMissing>
{:else}
	<div class="screen">
		<header>
			<a class="back" href="{base}/log" aria-label="Tillbaka till loggen"><Icon name="back" /></a>
			<span class="pnr">{patrol.number}</span>
			<div class="pwho">
				<h1 class="pname" tabindex="-1" bind:this={heading}>
					<span class="eyebrow">Rätta poängen <span class="sr-only">för {patrol.number}</span></span>
					{patrol.name}
				</h1>
				<span class="psub">{patrol.track} · {shortTroop(patrol.troop)} · {app.station?.code} {app.station?.name}</span>
			</div>
		</header>

		<main>
			<div role="status" class="said" data-testid="lead-result">
				{#if result?.ok}<p class="result">{result.text}</p>{/if}
			</div>
			{#if result && !result.ok && !editing}<p class="result bad" role="alert" data-testid="lead-problem">{result.text}</p>{/if}
			{#if !app.isLead}
				<p>Du är inte kontrollansvarig, så du kan inte rätta poäng.</p>
			{:else}
				<p class="help">Rättningen är ditt beslut som kontrollansvarig och gäller direkt. Den behöver täckning. Funktionärernas rapporter finns kvar.</p>
				{#if linked}
					<a class="conflict" href="{base}/conflicts?konflikt={patrol.id}&kontroll={linked.stationId}">
						<Icon name="alert" /><span
							>Det finns en öppen konflikt om patrullen. {linked.hqOnly ? 'Ledningen avgör den.' : 'Där kan du välja en av rapporterna.'}</span
						>
						<strong>Visa</strong>
					</a>
				{/if}
				{#each rows as { item: it, server, can } (it.id)}
					{@const edit = editing?.itemId === it.id ? editing : null}
					<section class="item" aria-labelledby="i-{it.id}" data-testid="correct-item">
						<div class="now">
							<div>
								<h2 id="i-{it.id}">{it.name}</h2>
								<span class="by">{server ? by(server) : ''}</span>
							</div>
							<span class="v" data-testid="score-now">{server ? text(server, it) : 'Ej rapporterad'}</span>
						</div>
						{#if can === 'hq' && !edit}
							<p data-testid="hq-only">
								<strong
									>{server?.decidedBy === 'hq'
										? 'Ledningen har bestämt poängen, så bara de kan ändra den.'
										: 'Ledningen avgör konflikten om den här poängen.'}</strong
								>
							</p>
						{:else if can === 'own'}
							<p>Bara du har rapporterat här. <a href="{base}/score/{patrol.number}">Ändra din rapport</a> som vanligt.</p>
						{:else if can === 'none'}
							<p>Det finns ingen poäng att rätta. <a href="{base}/score/{patrol.number}">Rapportera</a> som vanligt.</p>
						{:else if !edit}
							<div class="actions">
								<button type="button" class="act" id="start-{it.id}" aria-describedby="i-{it.id}" onclick={() => start(it.id, false)}>
									{isScorable(it.mode) ? 'Skriv ny poäng' : 'Checka in'}
								</button>
								{#if server?.state === 'active'}
									<button type="button" class="act danger" aria-describedby="i-{it.id}" onclick={() => start(it.id, true)}>Ta bort…</button>
								{/if}
							</div>
						{:else}
							<form
								class="edit"
								onsubmit={(e) => {
									e.preventDefault();
									if (server) void send(it, server);
								}}
							>
								<h3 id="edit-{it.id}" tabindex="-1">
									{edit.remove
										? `Ta bort poängen för ${patrol.number} ${patrol.name}?`
										: isScorable(it.mode)
											? 'Vilken poäng ska gälla?'
											: 'Checka in patrullen här?'}
								</h3>
								{#if !edit.remove && isScorable(it.mode)}
									<ItemInput item={it} heading="Ny poäng" bind:value bind:style />
								{/if}
								{#if app.waiting(patrol.id, app.stationId ?? '')}<p class="by">Din egen rapport om patrullen är inte skickad än. Den skickas först.</p>{/if}
								{#if result && !result.ok}<p
										class="result bad"
										role="alert"
										data-testid="lead-problem"
										{@attach (el: HTMLElement) => el.scrollIntoView({ block: 'center' })}
									>
										{result.text}
									</p>{/if}
								{#if arrived}
									{@const reported = reportsIn(arrived, it.id)}
									<a class="conflict" href="{base}/conflicts?konflikt={patrol.id}&kontroll={arrived.stationId}" data-testid="arrived">
										<Icon name="alert" /><span>{reported.length ? `Rapporterat: ${reported.join(', ')}` : 'Det finns en öppen konflikt om patrullen.'}</span>
										<strong>Visa konflikten</strong>
									</a>
								{/if}
								<div class="actions">
									<button class="act {edit.remove ? 'remove' : 'primary'}" disabled={!edit.remove && !ready(it)} aria-disabled={sending || undefined}>
										{sending ? 'Skickar…' : edit.remove ? 'Ja, ta bort' : 'Spara rättningen'}
									</button>
									<button type="button" class="act" onclick={() => cancel(it.id)}>Avbryt</button>
								</div>
							</form>
						{/if}
					</section>
				{/each}
			{/if}
		</main>
	</div>
{/if}

<style>
	.screen {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
	}
	header {
		padding: 10px 12px;
		display: flex;
		align-items: center;
		gap: 10px;
		background: var(--surface);
		border-top: 4px solid var(--event-stripe, var(--orange));
		border-bottom: 1px solid var(--line);
		flex: none;
	}
	.back {
		width: 48px;
		height: 56px;
		display: flex;
		align-items: center;
		justify-content: center;
		color: var(--ink);
		flex: none;
	}
	.pnr {
		min-width: 56px;
		height: 56px;
		padding: 0 6px;
		border-radius: 15px;
		background: var(--brand);
		color: #fff;
		display: flex;
		align-items: center;
		justify-content: center;
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 21px;
		flex: none;
	}
	.pwho {
		display: flex;
		flex-direction: column;
		min-width: 0;
	}
	.pname {
		font-size: 22px;
		line-height: 1.15;
		overflow-wrap: anywhere;
	}
	.eyebrow {
		display: block;
		font-family: var(--font-ui);
		font-size: 15px;
		letter-spacing: 0;
		color: var(--brand);
	}
	.psub {
		font-size: 13px;
		color: var(--ink-2);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	main {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 12px 14px 24px;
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
	.said:empty {
		display: contents;
	}
	.help,
	.by {
		font-size: 14px;
		color: var(--ink-2);
	}
	.result {
		background: var(--ok-tint);
		color: var(--brand-2);
		font-weight: 700;
		border-radius: 12px;
		padding: 10px 12px;
	}
	.result.bad {
		background: var(--danger);
		color: #fff;
	}
	.conflict {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 56px;
		padding: 8px 12px;
		border-radius: 12px;
		background: var(--danger-tint);
		border: 1px solid var(--danger);
		color: var(--ink);
		font-size: 15px;
		text-decoration: none;
	}
	.conflict span {
		flex: 1;
	}
	.conflict :global(svg),
	.conflict strong {
		flex: none;
		color: var(--danger);
	}
	.item {
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--r-lg);
		padding: 14px;
		display: flex;
		flex-direction: column;
		gap: 12px;
	}
	.now {
		display: flex;
		justify-content: space-between;
		align-items: center;
		gap: 12px;
	}
	.now div {
		min-width: 0;
		overflow-wrap: anywhere;
	}
	h2 {
		font-size: 19px;
	}
	h3 {
		font-size: 17px;
		overflow-wrap: anywhere;
	}
	.v {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 24px;
		white-space: nowrap;
	}
	.edit {
		display: flex;
		flex-direction: column;
		gap: 12px;
		border-top: 1px solid var(--line);
		padding-top: 12px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.act {
		flex: 1 1 auto;
		min-height: 56px;
		padding: 0 14px;
		border-radius: 12px;
		font-weight: 800;
		font-size: 16px;
		border: 1.5px solid var(--line-strong);
		background: var(--surface);
		color: var(--ink);
	}
	.act.primary {
		background: var(--brand);
		border-color: var(--brand);
		color: #fff;
	}
	.act.danger {
		flex: 0 0 auto;
		color: var(--danger);
	}
	.act.remove {
		background: var(--danger);
		border-color: var(--danger);
		color: #fff;
	}
	.act:disabled {
		background: var(--line);
		border-color: var(--line);
		color: var(--ink-2);
	}
</style>
