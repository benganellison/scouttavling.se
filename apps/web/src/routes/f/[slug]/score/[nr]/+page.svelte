<script lang="ts">
	import ItemInput from '#lib/field/ui/ItemInput.svelte';
	import NoteField from '#lib/field/ui/NoteField.svelte';
	import PatrolMissing from '#lib/field/ui/PatrolMissing.svelte';
	import { onDestroy, untrack } from 'svelte';
	import { page } from '$app/state';
	import { evaluate, isCheckpointOnly, scorableItems } from '@scouttavling/domain';
	import { useField, hhmm, shortTroop, UNDO_MS, type PackItem } from '#lib/field/app.svelte.ts';
	import { whoDecides } from '#lib/field/lead.ts';
	import { patrolOnPage } from '#lib/field/patrolOnPage.svelte.ts';
	import TrackChip from '#lib/ui/brand/TrackChip.svelte';
	import Icon from '#lib/field/ui/Icon.svelte';

	const app = useField();
	const base = `/f/${app.slug}`;
	const onPage = patrolOnPage(app, () => Number(page.params.nr));
	/** Removed while something was being entered here: it can still be reported, and is kept with the patrol. */
	const removed = $derived.by(() => (entered || saved || busy || failed ? onPage.gone : null));
	const patrol = $derived(onPage.patrol ?? removed);

	let values = $state<Record<string, number | null>>({});
	let styles = $state<Record<string, number | null>>({});
	/** What the page was filled in with: this phone's earlier report, or nothing. */
	let start = $state.raw<{ values: Record<string, number | null>; styles: Record<string, number | null> }>({ values: {}, styles: {} });
	let note = $state('');
	let showNote = $state(false);
	let prefilled = $state<string | null>(null);
	let saved = $state<{ groupId: string; line: string; at: number } | null>(null);
	let undone = $state(false);
	let busy = $state(false);
	/** The last save did not go through. What was entered stays. */
	let failed = $state(false);
	let tick = $state(Date.now());
	const timer = setInterval(() => (tick = Date.now()), 250);
	// From the start, not from "Spara": the phone usually learns that it has lost its access in between.
	const releasePack = app.holdPack();
	onDestroy(() => {
		clearInterval(timer);
		releasePack();
		app.dropKeptPack();
	});

	// Pre-fill with this phone's own report when changing it ("Ändra poäng"). Somebody else's score is only
	// shown: copied from there, it would be no report of what the volunteer saw.
	$effect(() => {
		if (!patrol || prefilled === patrol.id || !app.items.length) return;
		const v: Record<string, number | null> = {};
		const s: Record<string, number | null> = {};
		for (const it of app.items) {
			const own = app.own(patrol.id, it.id);
			v[it.id] = own?.raw.value ?? null;
			s[it.id] = own?.raw.style ?? null;
		}
		values = v;
		styles = s;
		start = { values: { ...v }, styles: { ...s } };
		prefilled = patrol.id;
	});

	const manual = $derived(scorableItems(app.items));
	const autoItems = $derived(app.items.filter((i) => i.mode === 'AUTO_ON_SCAN'));
	const checkin = $derived(isCheckpointOnly(app.items));
	const single = $derived(manual.length === 1);

	function complete(it: PackItem) {
		return values[it.id] != null && (!it.styleEnabled || styles[it.id] != null);
	}
	const ready = $derived(checkin || (manual.length > 0 && manual.every(complete)));
	const totals = $derived.by(() => {
		let p = 0;
		let s = 0;
		for (const it of manual) {
			if (values[it.id] == null) continue;
			try {
				const r = evaluate(it, { value: values[it.id]!, style: it.styleEnabled ? (styles[it.id] ?? it.styleMin) : null });
				p += r.points;
				s += it.styleEnabled ? (styles[it.id] ?? 0) : 0;
			} catch {
				/* incomplete */
			}
		}
		return { p, s };
	});
	const anyStyle = $derived(manual.some((i) => i.styleEnabled));
	const sumText = $derived(anyStyle ? `${totals.p} + ${totals.s} = ${totals.p + totals.s} p` : `${totals.p} p`);
	const saveLabel = $derived.by(() => {
		if (checkin) return `Checka in ${patrol?.name ?? ''}`;
		if (ready) return `Spara ${sumText}`;
		const missing = manual.find((i) => values[i.id] == null);
		if (missing) return manual.length > 1 ? `Välj ${missing.name.toLowerCase()}` : 'Välj poäng';
		return 'Välj stilpoäng';
	});

	const stored = $derived(patrol ? app.earlier(patrol.id) : null);
	/** Something here would be lost: it is not what the page started with. */
	const entered = $derived(!!note.trim() || manual.some((i) => values[i.id] !== start.values[i.id] || (i.styleEnabled && styles[i.id] !== start.styles[i.id])));
	/** Leaves the phone with the patrol, but its line stays on the page: the number pad is below it. */
	let last = $state.raw<{ patrolId: string; report: NonNullable<typeof stored> } | null>(null);
	$effect.pre(() => {
		if (patrol && stored) last = { patrolId: patrol.id, report: stored };
	});
	const earlier = $derived(stored ?? (removed && last?.patrolId === removed.id ? last.report : null));
	const unsaved = $derived(!saved && (failed || (app.lostAccess && entered)));
	// Nothing to lose: the ordinary page for a phone without access.
	$effect(() => {
		if (app.lostAccess && !entered && !failed && !saved && !busy) untrack(releasePack);
	});

	async function save() {
		if (!patrol || !ready || busy) return;
		busy = true;
		failed = false;
		try {
			const entries = [
				...autoItems.filter((i) => !app.own(patrol.id, i.id)).map((i) => ({ itemId: i.id, value: 0, style: null })),
				...app.items.filter((i) => i.mode === 'CHECKIN').map((i) => ({ itemId: i.id, value: 0, style: null })),
				...manual.map((i, idx) => ({
					itemId: i.id,
					value: values[i.id]!,
					style: i.styleEnabled ? styles[i.id]! : null,
					note: idx === 0 && note.trim() ? note.trim() : null
				}))
			];
			const groupId = await app.saveScores(patrol, entries);
			navigator.vibrate?.(80);
			tick = Date.now();
			saved = { groupId, at: tick, line: checkin ? `${patrol.name} incheckade ${hhmm(app.serverNow())}` : `${patrol.name} · ${sumText}` };
			undone = false;
		} catch (e) {
			console.error(e);
			failed = true;
		} finally {
			busy = false;
		}
	}

	const undoLeft = $derived(saved ? Math.max(0, Math.ceil((saved.at + UNDO_MS - tick) / 1000)) : 0);

	async function undo() {
		if (!saved) return;
		await app.undo(saved.groupId);
		saved = null;
		undone = true;
		prefilled = null;
	}
</script>

{#if !patrol}
	<PatrolMissing nr={page.params.nr} gone={!!onPage.gone} back="{base}/scan" />
{:else}
	<div class="screen">
		<header inert={!!saved}>
			<a class="back" href="{base}/scan" aria-label="Tillbaka"><Icon name="back" /></a>
			<span class="pnr">{patrol.number}</span>
			<div class="pwho">
				<h1 class="pname">{patrol.name}</h1>
				<!-- In the place of a line that is there anyway: nothing may move under a finger on the number pad. -->
				<span role="status">
					{#if removed}
						<strong class="psub removed" data-testid="patrol-removed">Borttagen. Du kan ändå spara.</strong>
					{/if}
				</span>
				{#if !removed}
					<span class="psub"
						><TrackChip color={app.pack?.tracks.find((t) => t.id === patrol.trackId)?.color} size={11} />
						{patrol.track} · {shortTroop(patrol.troop)} · {app.station?.code}
						{app.station?.name}</span
					>
				{/if}
			</div>
		</header>

		<main class:single inert={!!saved}>
			{#if undone}<p class="undone" role="status">Ångrat — inget sparades. Välj igen eller gå tillbaka.</p>{/if}
			{#if earlier && !undone && !saved}
				<p class="editing">
					{#if earlier.by === 'me'}
						Ändrar din rapport från {hhmm(earlier.at)}
					{:else}
						Redan rapporterad {hhmm(earlier.at)} av {earlier.name}{checkin
							? '.'
							: `: ${anyStyle ? `${earlier.points} + ${earlier.stylePoints}` : earlier.points} p. Om dina poäng är andra avgör ${whoDecides(app.hqDecides(patrol.id))} vilka som gäller.`}
					{/if}
				</p>
			{/if}

			{#each autoItems as it (it.id)}
				{@const own = app.own(patrol.id, it.id)}
				<div class="auto">
					<span class="tick"><Icon name="check" size={20} stroke={3} /></span>
					<span class="auto-name">{it.name}</span>
					<span class="auto-at">{own ? hhmm(own.at) : hhmm(app.now + (app.packRow?.offsetMs ?? 0))} · automatiskt</span>
				</div>
			{/each}

			{#if !checkin}
				<!-- A start/finish checkpoint can also have scored parts: saving checks the patrol in too. -->
				{#each app.items.filter((i) => i.mode === 'CHECKIN') as it (it.id)}
					<div class="auto">
						<span class="tick"><Icon name="check" size={20} stroke={3} /></span>
						<span class="auto-name">{it.name}</span>
						<span class="auto-at">checkas in när du sparar</span>
					</div>
				{/each}
			{/if}
			{#if checkin}
				<div class="checkin">
					<span class="eyebrow">Checkpoint · inga poäng</span>
					<span class="ck-big">{patrol.name} har kommit fram till {app.station?.name}</span>
					<span class="muted">Ett tryck checkar in patrullen. Tävlingsledningen ser att de är här.</span>
				</div>
			{/if}

			{#each manual as it (it.id)}
				<ItemInput
					item={it}
					heading={manual.length > 1 || it.name !== app.station?.name ? it.name : 'Poäng'}
					bind:value={values[it.id]}
					bind:style={styles[it.id]}
					fill={single}
				/>
			{/each}

			{#if showNote}
				<NoteField bind:value={note} label="Anteckning" help="Bara om poängen behöver förklaras. Kontrollansvarig och ledningen kan läsa den." />
			{/if}
		</main>

		<footer inert={!!saved}>
			{#if unsaved}
				<p class="failed" role="alert" data-testid="save-failed">
					<strong>Rapporten är INTE sparad.</strong>
					{#if app.lostAccess}
						Telefonen har förlorat sin behörighet. Skriv upp poängen, skanna inbjudan igen och rapportera sedan på nytt.
					{:else}
						Det du har fyllt i finns kvar här. Försök igen, och skriv upp poängen på papper om det inte går.
					{/if}
				</p>
			{/if}
			<button type="button" class="save" disabled={!ready || busy} onclick={save}>{saveLabel}</button>
			{#if !checkin && !showNote}
				<button type="button" class="add-note" onclick={() => (showNote = true)}>+ Anteckning (valfritt)</button>
			{/if}
		</footer>

		{#if saved}
			<div class="success">
				<span class="ring"><Icon name="check" size={64} stroke={3} /></span>
				<!-- Only this is announced (not the undo countdown, which changes every second). -->
				<div role="status" class="s-said">
					<span class="s-title">Sparat!</span>
					<span class="s-line">{saved.line}</span>
				</div>
				<span class="s-pill"
					><Icon name="check" size={14} stroke={2.8} /> {app.lostAccess ? 'Rapporten är sparad' : 'Sparad i telefonen · skickas automatiskt'}</span
				>
				<div class="s-actions">
					<!-- svelte-ignore a11y_autofocus -->
					<a class="s-next" href="{base}/scan" autofocus>Skanna nästa patrull</a>
					{#if undoLeft > 0 && !app.lostAccess}
						<button type="button" class="s-undo" onclick={undo}><Icon name="undo" size={20} /> Ångra ({undoLeft} s)</button>
					{:else}
						<a class="s-undo" href={base}>Till kontrollen</a>
					{/if}
				</div>
			</div>
		{/if}
	</div>
{/if}

<style>
	.screen {
		flex: 1;
		min-height: 0;
		display: flex;
		flex-direction: column;
		overflow: hidden;
		position: relative;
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
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 24px;
		line-height: 1.1;
	}
	.psub {
		font-size: 13px;
		color: var(--ink-2);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	strong.removed {
		color: var(--danger);
	}
	main {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 12px 14px 4px;
		display: flex;
		flex-direction: column;
		gap: 16px;
	}
	.undone,
	.editing {
		margin: 0;
		font-size: 14px;
		font-weight: 700;
		border-radius: 12px;
		padding: 10px 12px;
		background: var(--warn-tint);
		color: var(--warn-ink);
	}
	.editing {
		background: var(--tint);
		color: var(--brand);
	}
	.auto {
		display: flex;
		align-items: center;
		gap: 12px;
		background: var(--ok-tint);
		border-radius: 14px;
		padding: 12px 14px;
		min-height: 56px;
	}
	.tick {
		width: 32px;
		height: 32px;
		border-radius: 50%;
		background: var(--brand);
		color: #fff;
		display: flex;
		align-items: center;
		justify-content: center;
		flex: none;
	}
	.auto-name {
		font-weight: 800;
		font-size: 17px;
		flex: 1;
	}
	.auto-at {
		font-size: 14px;
		font-weight: 700;
		color: var(--brand-2);
	}
	.checkin {
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: 20px;
		padding: 24px 20px;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.eyebrow {
		font-size: 13px;
		font-weight: 800;
		letter-spacing: 0.06em;
		text-transform: uppercase;
		color: var(--warn-ink);
	}
	.ck-big {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 28px;
		line-height: 1.15;
	}
	.failed {
		margin: 0 0 6px;
		background: var(--danger);
		color: #fff;
		border-radius: 12px;
		padding: 10px 12px;
		font-size: 15px;
	}
	footer {
		padding: 10px 14px calc(12px + env(safe-area-inset-bottom));
		display: flex;
		flex-direction: column;
		gap: 4px;
		flex: none;
	}
	.save {
		min-height: 68px;
		border-radius: 18px;
		border: 0;
		background: var(--cta);
		color: #fff;
		font-weight: 800;
		font-size: 21px;
	}
	.save:disabled {
		background: var(--line);
		color: var(--ink-2);
	}
	.add-note {
		min-height: 44px;
		border: 0;
		background: none;
		color: var(--ink-2);
		font-weight: 700;
		font-size: 15px;
	}
	.success {
		position: absolute;
		inset: 0;
		background: var(--brand);
		color: #fff;
		display: flex;
		flex-direction: column;
		align-items: center;
		justify-content: center;
		gap: 16px;
		padding: 24px;
		text-align: center;
		z-index: 5;
	}
	.ring {
		width: 120px;
		height: 120px;
		border-radius: 50%;
		background: var(--ok);
		display: flex;
		align-items: center;
		justify-content: center;
	}
	.s-title {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 44px;
		letter-spacing: -0.02em;
	}
	.s-line {
		font-size: 22px;
		font-weight: 700;
		color: var(--on-brand);
	}
	.s-pill {
		display: inline-flex;
		align-items: center;
		gap: 8px;
		font-size: 14px;
		font-weight: 700;
		color: var(--on-brand);
		background: var(--brand-2);
		padding: 8px 14px;
		border-radius: 999px;
	}
	.s-actions {
		display: flex;
		flex-direction: column;
		gap: 12px;
		width: 100%;
		margin-top: 20px;
	}
	.s-said {
		display: flex;
		flex-direction: column;
		align-items: center;
		gap: 4px;
	}
	/* White on the Scoutblå overlay: clearly THE next step (the outlined undo is secondary). */
	.s-next {
		min-height: 68px;
		border-radius: 18px;
		background: #fff;
		color: var(--brand);
		font-weight: 800;
		font-size: 20px;
		display: flex;
		align-items: center;
		justify-content: center;
		text-decoration: none;
	}
	.s-next:hover {
		color: var(--brand);
	}
	.s-undo {
		min-height: 60px;
		border-radius: 18px;
		border: 1.5px solid var(--line-on-brand);
		background: transparent;
		color: #fff;
		font-weight: 800;
		font-size: 18px;
		display: flex;
		align-items: center;
		justify-content: center;
		gap: 8px;
		text-decoration: none;
	}
	.s-undo:hover {
		color: #fff;
	}
</style>
