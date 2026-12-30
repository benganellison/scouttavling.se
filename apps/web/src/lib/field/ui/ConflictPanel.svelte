<script lang="ts">
	/**
	 * One conflict in the log: both sides, taking the report back, and the comment on it. The page owns
	 * `draft` (the comment being written, null when the editor is closed), so the text survives a sync, the
	 * end of the conflict (`conflict` null) and the loss of the report (`reported` false).
	 */
	import { tick } from 'svelte';
	import NoteField from './NoteField.svelte';
	import { hhmm, useField, type PackPatrol } from '../app.svelte.ts';
	import { whoDecides } from '../lead.ts';
	import type { ReportedValue } from '../protocol.ts';
	import type { OpenConflict } from '../reports.ts';

	let {
		patrol,
		conflict,
		reported,
		draft = $bindable(),
		onwithdraw,
		oncomment
	}: {
		patrol: PackPatrol;
		conflict: OpenConflict | null;
		/** This phone still has a report here. */
		reported: boolean;
		draft: string | null;
		onwithdraw: () => Promise<void>;
		/** Resolves to false when the comment was not saved. */
		oncomment: (text: string) => Promise<boolean>;
	} = $props();

	const app = useField();
	let confirming = $state(false);
	let busy = $state(false);
	let withdrawBtn = $state<HTMLButtonElement | null>(null);
	let writeBtn = $state<HTMLButtonElement | null>(null);

	const styleOn = $derived(app.items.some((i) => i.styleEnabled));
	const comment = $derived(conflict?.comment ?? null);
	const text = (v: { points: number; stylePoints: number }) => (styleOn ? `${v.points} + ${v.stylePoints}` : `${v.points}`);
	const now = $derived(conflict && app.scoreApart(conflict));
	/** Whom the comment is for. The station's leads can read it also when only HQ decides, and the help text says so. */
	const readers = $derived(whoDecides(conflict ? conflict.hqOnly : app.hqDecides(patrol.id)));
	const canSave = $derived(!!conflict || reported || app.lostAccess);

	async function cancelWithdraw() {
		confirming = false;
		await tick();
		withdrawBtn?.focus();
	}
	async function withdraw() {
		busy = true;
		await onwithdraw();
		busy = false;
		confirming = false;
	}
	async function closeEditor() {
		draft = null;
		await tick();
		writeBtn?.focus();
	}
	async function save(value: string) {
		if (busy) return;
		busy = true;
		const ok = await oncomment(value);
		busy = false;
		if (ok) await closeEditor();
	}
</script>

{#snippet report(who: string, at: number, values: ReportedValue[], waiting: boolean)}
	<li data-testid="conflict-report">
		<span class="who">
			<strong>{who}</strong>
			<span class="when">Rapporterade {hhmm(at)}{waiting ? ' · ändringen är inte skickad än' : ''}</span>
		</span>
		{#if app.items.length > 1}
			<dl>
				{#each app.items as it (it.id)}
					{@const v = values.find((x) => x.itemId === it.id)}
					<div>
						<dt>{it.name}</dt>
						<dd>{v ? text(v) : 'ej rapporterad'}</dd>
					</div>
				{/each}
			</dl>
		{:else if values[0]}
			<span class="score">{text(values[0])}</span>
		{/if}
	</li>
{/snippet}

<section class="panel" tabindex="-1" id="konflikt-{patrol.id}" aria-label="Konflikt om {patrol.number} {patrol.name}" data-testid="conflict-panel">
	{#if conflict}
		<p>
			<strong>Konflikt:</strong>
			{conflict.others?.length ? 'rapporterna är olika.' : 'din rapport skiljer sig från poängen som gäller nu.'} Kontrollera att du rapporterade rätt patrull.
		</p>
		<ul>
			{@render report('Du', conflict.own.at, conflict.own.values, conflict.own.waiting)}
			{#each conflict.others ?? [] as o, n (n)}
				{@render report(o.by, o.at, o.values, false)}
			{/each}
		</ul>
		{#if now}
			<p data-testid="score-now">
				Poäng nu: <strong>{now.points === null ? 'ingen poäng' : text({ points: now.points, stylePoints: now.stylePoints })}</strong>{now.by
					? ` (${now.by})`
					: ''}.
			</p>
		{/if}
		<p>
			Var det fel patrull? Ta tillbaka din rapport. Annars avgör {app.isLead && !conflict.hqOnly
				? 'du som är kontrollansvarig, eller ledningen,'
				: whoDecides(conflict.hqOnly)}
			{conflict.others?.length ? 'vilken som gäller' : 'vad som gäller'}{#if draft === null && comment && !comment.text}, och en kommentar kan hjälpa dem{/if}.
		</p>
		<div class="actions">
			{#if confirming}
				<!-- svelte-ignore a11y_autofocus -->
				<button type="button" class="act danger" autofocus disabled={busy} onclick={withdraw}>Ja, ta tillbaka</button>
				<button type="button" class="act" onclick={cancelWithdraw}>Avbryt</button>
			{:else}
				<button type="button" class="act primary" bind:this={withdrawBtn} onclick={() => (confirming = true)}>Ta tillbaka min rapport</button>
			{/if}
		</div>
	{:else if reported}
		<p role="status">Konflikten är över. Du kan ändå spara kommentaren på din rapport.</p>
	{:else if !app.lostAccess}
		<p role="status">Du har ingen rapport kvar här, så det finns inget att kommentera.</p>
	{/if}

	{#if draft !== null}
		<div class="comment">
			<NoteField bind:value={draft} label="Kommentar till {readers}" help="Bara kontrollansvarig och ledningen kan läsa den." autofocus />
			<div class="actions">
				{#if canSave}
					<button type="button" class="act primary" disabled={busy} onclick={() => save(draft ?? '')}>Spara kommentaren</button>
				{/if}
				{#if comment?.text}
					<button type="button" class="act" disabled={busy} onclick={() => save('')}>Ta bort kommentaren</button>
				{/if}
				<button type="button" class="act" onclick={closeEditor}>Avbryt</button>
			</div>
		</div>
	{:else if comment}
		<div class="comment">
			{#if comment.state === 'refused'}
				<p class="refused" role="alert">Kommentaren kom inte fram. Försök igen, eller ring ledningen.</p>
			{/if}
			{#if comment.text}
				<p class="text" data-testid="own-comment">
					<strong>Din kommentar till {readers}:</strong>
					{comment.text}
					{#if comment.state !== 'refused'}<span class="when">· {comment.state === 'waiting' ? 'väntar på att skickas' : 'skickad'}</span>{/if}
				</p>
			{:else if comment.state === 'waiting'}
				<p class="when">Kommentaren är borttagen · väntar på att skickas</p>
			{/if}
			<div class="actions">
				<button type="button" class="act" bind:this={writeBtn} onclick={() => (draft = comment.text)}>
					{comment.text ? 'Ändra kommentaren' : `Skriv en kommentar till ${readers}`}
				</button>
			</div>
		</div>
	{/if}
</section>

<style>
	.panel {
		background: var(--danger-tint);
		border-radius: 12px;
		padding: 10px 12px;
		margin-bottom: 10px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	p {
		margin: 0;
		font-size: 15px;
	}
	ul {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		align-items: center;
		justify-content: space-between;
		gap: 4px 12px;
		background: var(--surface);
		border-radius: 10px;
		padding: 8px 12px;
	}
	.who {
		display: flex;
		flex-direction: column;
		min-width: 0;
		overflow-wrap: anywhere;
		font-size: 16px;
	}
	.when {
		font-size: 14px;
		color: var(--ink-2);
	}
	.score {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 22px;
		white-space: nowrap;
	}
	dl {
		flex-basis: 100%;
		margin: 0;
		font-size: 15px;
	}
	dl div {
		display: flex;
		justify-content: space-between;
		gap: 12px;
	}
	dd {
		margin: 0;
		font-weight: 800;
		white-space: nowrap;
	}
	.comment {
		display: flex;
		flex-direction: column;
		gap: 8px;
	}
	.text {
		overflow-wrap: anywhere;
		white-space: pre-line;
	}
	.refused {
		color: var(--danger);
		font-weight: 700;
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
		color: var(--danger);
	}
</style>
