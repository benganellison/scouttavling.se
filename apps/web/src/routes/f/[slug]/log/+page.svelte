<script lang="ts">
	import { isCheckpointOnly } from '@scouttavling/domain';
	import { afterNavigate, goto } from '$app/navigation';
	import { page } from '$app/state';
	import { onDestroy, onMount, tick, untrack } from 'svelte';
	import { fieldDb } from '#lib/field/db.ts';
	import { forgetCompetition } from '#lib/field/forget.ts';
	import { useField, hhmm, shortTroop, type PackPatrol } from '#lib/field/app.svelte.ts';
	import { applyContrast, readContrast } from '#lib/field/contrast.ts';
	import { whoDecides } from '#lib/field/lead.ts';
	import ConflictPanel from '#lib/field/ui/ConflictPanel.svelte';
	import Icon from '#lib/field/ui/Icon.svelte';
	import SyncPill from '#lib/field/ui/SyncPill.svelte';
	import TabBar from '#lib/field/ui/TabBar.svelte';

	const app = useField();
	const base = `/f/${app.slug}`;
	let q = $state('');
	let open = $state<string | null>(null);
	let confirmForget = $state(false);
	let sun = $state(readContrast());
	let forgetBtn = $state<HTMLButtonElement | null>(null);
	async function cancelForget() {
		confirmForget = false;
		await tick();
		forgetBtn?.focus();
	}
	/** A report to remove: one tap asks first ("Ta bort" sits right next to "Ändra poäng"). */
	let confirmRemove = $state<string | null>(null);
	/** What did not get saved. Outside the list: if the phone has lost its access, the row is gone too. */
	let failed = $state<string | null>(null);
	const advice = $derived(app.lostAccess ? 'Telefonen har förlorat sin behörighet. Ring tävlingsledningen.' : 'Försök igen.');
	onDestroy(() => app.dropKeptPack());

	/** Said to a screen reader when a row or panel is gone. The region is always there, or it would not be read. */
	let said = $state('');
	let withdrawing = false;
	let heading = $state<HTMLElement | null>(null);
	/** To the patrol's row, or the page's heading when that is gone too. */
	const focusRow = (patrolId: string) => (document.querySelector<HTMLElement>(`[data-patrol="${patrolId}"] .row`) ?? heading)?.focus();

	async function withdraw(patrolId: string) {
		failed = null;
		said = '';
		withdrawing = true;
		try {
			await app.voidPatrol(patrolId);
			open = null;
			confirmRemove = null;
			if (draft?.patrolId === patrolId) draft = null; // there is nothing left to comment
			await tick();
			focusRow(patrolId);
			said = 'Rapporten är tillbakatagen.';
		} catch (e) {
			console.error(e);
			failed = 'Rapporten är INTE tillbakatagen.';
		} finally {
			withdrawing = false;
		}
	}

	/** The comment being written. Kept here and not in the row, which a sync can move or remove. */
	let draft = $state<{ patrolId: string; stationId: string | null; text: string; before: string } | null>(null);
	function edit(patrolId: string, text: string | null) {
		if (text !== null) {
			draft = { patrolId, stationId: app.stationId, text, before: draftFor(patrolId)?.before ?? text };
			return;
		}
		// Closed: nothing is left to keep the page for, also after a failed attempt to save it.
		draft = null;
		failed = null;
		app.dropKeptPack();
	}
	const drafted = $derived(!!draft && draft.text.trim() !== draft.before.trim());
	/** Said as soon as the access is lost, not only when it is tried. */
	const problem = $derived(failed ?? (app.lostAccess && drafted ? 'Kommentaren är INTE sparad.' : null));
	// The page stays when the phone loses its access, as long as there is a comment to lose.
	const holding = $derived(!!draft && (!app.lostAccess || drafted));
	$effect(() => {
		if (holding) return untrack(() => app.holdPack());
	});
	const draftFor = (patrolId: string) => (draft?.patrolId === patrolId && draft.stationId === app.stationId ? draft : null);

	async function comment(patrolId: string, text: string) {
		failed = null;
		try {
			await app.setNote(patrolId, text);
			return true;
		} catch (e) {
			console.error(e);
			failed = 'Kommentaren är INTE sparad.';
			return false;
		}
	}

	/** The banner's link: show that conflict, whatever station or search is selected here. */
	async function showLinked() {
		const patrolId = page.url.searchParams.get('konflikt');
		const stationId = page.url.searchParams.get('kontroll');
		if (!patrolId) return;
		if (stationId && stationId !== app.stationId && app.pack?.myStationIds.includes(stationId)) await app.selectStation(stationId);
		q = '';
		await tick();
		const panel = document.getElementById(`konflikt-${patrolId}`);
		panel?.closest('li')?.scrollIntoView({ block: 'start' });
		panel?.focus({ preventScroll: true });
	}
	// Also when the link is followed on this page. (On a reload the page appears after the navigation.)
	afterNavigate(showLinked);
	onMount(showLinked);

	async function dismissGone(patrolId: string) {
		await app.dismissGone(patrolId);
		await tick();
		heading?.focus();
	}

	/** The volunteer is done: the competition (patrol list, contacts, reports) leaves this phone. */
	async function forget() {
		await forgetCompetition(fieldDb(), app.slug, { keepUnsent: false });
		location.href = '/';
	}

	const elsewhere = $derived(
		app.conflictsElsewhere.map((c) => {
			const st = app.pack?.stations.find((s) => s.id === c.stationId);
			return { ...c, station: st ? `${st.code} ${st.name}` : 'en annan kontroll' };
		})
	);
	const styleOn = $derived(app.items.some((i) => i.styleEnabled));
	const checkin = $derived(isCheckpointOnly(app.items));

	/** One row per patrol that has (or had, pending a void) a report at this station. */
	const rows = $derived.by(() => {
		type Row = Omit<NonNullable<ReturnType<typeof app.stationReport>>, 'result' | 'conflict'> & {
			p: PackPatrol;
			res: ReturnType<typeof app.stationResult>;
			conflict: boolean;
			serverText: string;
			editing: boolean;
			/** For a lead: the score is removed, or only part of it is left. */
			partly: boolean;
			removed: boolean;
			/** For a lead: an open conflict here. */
			toDecide: boolean;
		};
		const out: Row[] = [];
		for (const p of app.patrols) {
			const r = app.stationReport(p.id);
			const editing = !!draftFor(p.id);
			// Without a whole result a volunteer has nothing to do here, but a lead can put it right.
			const partly = !r?.result && app.canCorrect(p.id);
			const lead = {
				partly,
				removed: partly && app.leadScores(p.id).every((s) => s.server?.state !== 'active'),
				toDecide: !!app.leadConflicts?.some((c) => c.patrolId === p.id && c.stationId === app.stationId)
			};
			if (!r) {
				// Also when the report went away while a comment was being written: keep the text on the screen.
				if (editing || partly)
					out.push({
						p,
						res: null,
						at: 0,
						sync: 'synced' as const,
						voidPending: false,
						open: null,
						conflict: false,
						serverText: '',
						problem: null,
						review: false,
						mine: false,
						editing,
						...lead
					});
				continue;
			}
			const c = r.conflict;
			const serverText = !c ? '' : c.state === 'void' ? 'borttagen' : styleOn ? `${c.points} + ${c.stylePoints}` : `${c.points + c.stylePoints}`;
			out.push({
				p,
				res: r.result,
				at: r.at,
				sync: r.sync,
				voidPending: r.voidPending,
				open: r.open,
				conflict: !!c,
				serverText,
				problem: r.problem,
				review: r.review,
				mine: r.mine,
				editing,
				...lead
			});
		}
		const needle = q.trim().toLowerCase();
		// Conflicts first, and above them the one being commented: a row that moves loses the keyboard focus.
		const rank = (r: Row) => (r.editing ? 2 : r.open || r.conflict || r.toDecide ? 1 : 0);
		return out
			.filter((r) => !needle || r.editing || String(r.p.number).startsWith(needle) || r.p.name.toLowerCase().includes(needle))
			.sort((a, b) => rank(b) - rank(a) || b.at - a.at);
	});
	// A sync can move or remove the row or panel the volunteer is in: the focus must not be lost with it.
	$effect.pre(() => {
		void rows;
		const el = document.activeElement;
		const patrolId = el?.closest<HTMLElement>('[data-patrol]')?.dataset.patrol;
		if (!patrolId || !(el instanceof HTMLElement)) return;
		void tick().then(() => {
			if (withdrawing || (document.activeElement && document.activeElement !== document.body)) return;
			if (el.isConnected) el.focus({ preventScroll: true });
			else focusRow(patrolId);
		});
	});

	const syncLabel = { synced: 'Skickad', pending: 'Väntar på täckning', conflict: 'Konflikt', problem: 'Nekad', review: 'Hos tävlingsledningen' } as const;
	const offline = $derived(!app.online || (app.pendingCount + app.pendingNoteCount > 0 && !!app.lastFailedAt));

	const reportsWaiting = $derived(`${app.pendingCount} ${app.pendingCount === 1 ? 'rapport väntar' : 'rapporter väntar'}`);
	const notesWaiting = $derived(app.pendingNoteCount === 1 ? 'Kommentar väntar' : `${app.pendingNoteCount} kommentarer väntar`);
	/** What would be lost with the competition. */
	const unsent = $derived.by(() => {
		const { pendingCount: r, pendingNoteCount: n } = app;
		const parts = [
			...(r ? [`${r} ${r === 1 ? 'rapport' : 'rapporter'}`] : []),
			...(n ? [r ? `${n} ${n === 1 ? 'kommentar' : 'kommentarer'}` : n === 1 ? 'En kommentar' : `${n} kommentarer`] : [])
		];
		return parts.length ? `${parts.join(' och ')} är inte ${r + n === 1 ? 'skickad' : 'skickade'} och försvinner.` : null;
	});

	/** First in a sentence. */
	const decides = (patrolId: string) => {
		const who = whoDecides(app.hqDecides(patrolId));
		return who[0].toUpperCase() + who.slice(1);
	};

	function pts(r: (typeof rows)[number]) {
		if (r.voidPending) return 'tas bort';
		if (r.removed) return 'borttagen';
		if (!r.res) return '–';
		if (checkin) return 'incheckad';
		return styleOn ? `${r.res.points} + ${r.res.style}` : `${r.res.total}`;
	}
</script>

<div class="screen">
	<header>
		<div class="top">
			<span class="sub"
				>{app.station?.code} · {app.station?.name}{#if app.isLead}<span class="lead">Kontrollansvarig</span>{/if}</span
			>
			<SyncPill />
		</div>
		<h1 tabindex="-1" bind:this={heading}>Logg</h1>
		<p class="sr-only" role="status" data-testid="log-said">{said}</p>
	</header>

	{#if offline && app.pendingCount + app.pendingNoteCount > 0}
		<div class="offline" role="status">
			<Icon name="offline" />
			<div>
				<strong>Ingen täckning just nu</strong>
				<span>{app.pendingCount ? reportsWaiting : notesWaiting} · Inget går förlorat</span>
			</div>
		</div>
	{/if}

	<div class="search">
		<label for="sok" class="sr-only">Sök patrull</label>
		<Icon name="search" size={20} />
		<input id="sok" type="search" placeholder="Sök namn eller nummer" bind:value={q} autocomplete="off" />
	</div>

	{#if problem}<p class="failed" role="alert" data-testid="save-failed"><strong>{problem}</strong> {advice}</p>{/if}

	<main>
		{#each elsewhere as c (c.stationId)}
			<a class="elsewhere" data-testid="conflicts-elsewhere" href="{base}/log?konflikt={c.patrolId}&kontroll={c.stationId}">
				<Icon name="alert" size={20} />
				<span>{c.count} {c.count === 1 ? 'konflikt' : 'konflikter'} på {c.station}</span>
				<strong>Visa</strong>
			</a>
		{/each}
		{#if app.gone.length}
			<section class="gone" aria-labelledby="gone-h" data-testid="gone-reports">
				<h2 id="gone-h">Patruller som inte finns kvar</h2>
				<ul class="list">
					{#each app.gone as g (g.patrolId)}
						<li>
							<div class="row">
								<span class="who">
									<span class="name">{g.number === null ? 'Okänd patrull' : `Patrull ${g.number}`}</span>
									<span class="track">Borttagen ur tävlingen</span>
								</span>
								{#if g.points !== null}<span class="pts">{g.stylePoints ? `${g.points} + ${g.stylePoints}` : g.points}</span>{/if}
							</div>
							{#if g.problem}
								<div class="inline-alert">
									<p><strong>Nekad:</strong> {g.problem}</p>
									<div class="actions"><button type="button" class="act ghost" onclick={() => dismissGone(g.patrolId)}>Ta bort från loggen</button></div>
								</div>
							{/if}
							{#if g.review}<p class="review">Rapporten är sparad. Tävlingsledningen granskar den om patrullen återställs.</p>{/if}
							{#if g.waiting}<p class="review">Väntar på att skickas.</p>{/if}
						</li>
					{/each}
				</ul>
			</section>
		{/if}
		{#if rows.length}
			<ul class="list">
				{#each rows as r (r.p.id)}
					<li data-patrol={r.p.id} class:alert={r.sync === 'conflict' || r.sync === 'problem'}>
						<button type="button" class="row" aria-expanded={open === r.p.id} onclick={() => (open = open === r.p.id ? null : r.p.id)}>
							<span class="t">{r.at ? hhmm(r.at) : ''}</span>
							<span class="who">
								<span class="name">{r.p.name} <span class="nr">{r.p.number}</span></span>
								<span class="track">{r.p.track} · {shortTroop(r.p.troop)}</span>
							</span>
							<span class="pts">{pts(r)}</span>
							{#if r.at}<span class="sync {r.sync}" title={syncLabel[r.sync]} aria-label={syncLabel[r.sync]} data-testid="sync-{r.p.number}" data-sync={r.sync}>
									<Icon name={r.sync === 'synced' ? 'check' : r.sync === 'pending' ? 'clock' : 'alert'} size={16} stroke={3} />
								</span>{/if}
						</button>
						{#if r.editing || r.open?.others}
							<ConflictPanel
								patrol={r.p}
								conflict={r.open}
								reported={r.mine}
								bind:draft={() => draftFor(r.p.id)?.text ?? null, (text) => edit(r.p.id, text)}
								onwithdraw={() => withdraw(r.p.id)}
								oncomment={(text) => comment(r.p.id, text)}
							/>
						{:else if r.conflict}
							<div class="inline-alert">
								{#if r.mine}
									<p id="konflikt-{r.p.id}" tabindex="-1">
										<strong>Konflikt:</strong> Din: {pts(r)} · Poäng nu: {r.serverText}. {decides(r.p.id)} avgör vilken som gäller. Rapporterade du fel patrull?
									</p>
									<div class="actions">
										{#if confirmRemove === r.p.id}
											<button type="button" class="act danger" onclick={() => withdraw(r.p.id)}>Ja, ta tillbaka</button>
											<button type="button" class="act ghost" onclick={() => (confirmRemove = null)}>Avbryt</button>
										{:else}
											<button type="button" class="act primary" onclick={() => (confirmRemove = r.p.id)}>Ta tillbaka min rapport</button>
										{/if}
									</div>
								{:else}
									<p><strong>Konflikt:</strong> Du har tagit tillbaka din rapport. Poäng nu: {r.serverText}. {decides(r.p.id)} avgör vad som gäller.</p>
								{/if}
							</div>
						{/if}
						{#if r.toDecide}
							<a class="elsewhere decide" href="{base}/conflicts?konflikt={r.p.id}&kontroll={app.stationId}">
								<Icon name="alert" size={20} />
								<span>{r.open || r.conflict ? 'Alla rapporter i konflikten' : 'Konflikt mellan andras rapporter'}</span>
								<strong>Visa</strong>
							</a>
						{/if}
						{#if r.problem && (r.open || !r.conflict)}
							<div class="inline-alert">
								<p><strong>Nekad:</strong> {r.problem}</p>
								<div class="actions"><button type="button" class="act ghost" onclick={() => app.dismissProblem(r.p.id)}>Ta bort från loggen</button></div>
							</div>
						{:else if r.review}
							<p class="review">Väntar på granskning av tävlingsledningen.</p>
						{/if}
						{#if open === r.p.id && (r.res || r.partly)}
							<div class="actions expand">
								{#if confirmRemove === r.p.id && !r.conflict && !r.open}
									<p class="confirm-q" id="rm-q-{r.p.number}">Ta bort rapporten för {r.p.number} {r.p.name}?</p>
									<!-- svelte-ignore a11y_autofocus -->
									<button type="button" class="act danger" aria-describedby="rm-q-{r.p.number}" autofocus onclick={() => withdraw(r.p.id)}>Ja, ta bort</button>
									<button type="button" class="act ghost" onclick={() => (confirmRemove = null)}>Avbryt</button>
								{:else}
									{#if !r.partly}
										<button type="button" class="act primary" onclick={() => goto(`${base}/score/${r.p.number}`)}
											>{r.mine ? 'Ändra poäng' : 'Rapportera ändå'}</button
										>
									{/if}
									{#if r.mine && !r.conflict && !r.open}
										<button type="button" class="act danger" onclick={() => (confirmRemove = r.p.id)}>Ta bort…</button>
									{/if}
									{#if app.canCorrect(r.p.id)}
										<button type="button" class="act correct" class:primary={r.partly} onclick={() => goto(`${base}/correct/${r.p.number}`)}
											>Rätta poängen</button
										>
									{/if}
								{/if}
							</div>
						{/if}
					</li>
				{/each}
			</ul>
		{:else if q || !app.gone.length}
			<p class="empty">{q ? 'Ingen träff.' : 'Inga rapporter ännu. Skanna första patrullen från Kontroll.'}</p>
		{/if}

		<section class="phone-opts" aria-labelledby="opts-h">
			<h2 id="opts-h">Den här telefonen</h2>
			<label class="sun">
				<input type="checkbox" role="switch" bind:checked={sun} onchange={() => applyContrast(sun)} />
				<span><strong>Stark kontrast</strong><br /><span class="muted-s">Lättare att läsa i starkt solljus.</span></span>
			</label>
		</section>

		<section class="forget" aria-labelledby="forget-h">
			<h2 id="forget-h">Klar med tävlingen?</h2>
			<p>
				Telefonen glömmer tävlingen av sig själv en vecka efter att den är slut. Du kan också ta bort den nu: patrullerna, meddelandena och dina rapporter
				försvinner från telefonen (de som är skickade finns kvar hos tävlingsledningen).
			</p>
			{#if !confirmForget}
				<button type="button" class="btn-forget" bind:this={forgetBtn} onclick={() => (confirmForget = true)}>Ta bort tävlingen från telefonen</button>
			{:else}
				<div class="confirm" role="alertdialog" aria-labelledby="forget-q">
					<p id="forget-q">
						{#if unsent}<strong>{unsent}</strong> Vänta på täckning först om det ska med.{:else}Allt är skickat.{/if}
						Ta bort tävlingen från telefonen?
					</p>
					<button type="button" class="btn-forget danger" onclick={forget}>Ja, ta bort</button>
					<!-- svelte-ignore a11y_autofocus -->
					<button type="button" class="btn-forget" autofocus onclick={cancelForget}>Avbryt</button>
				</div>
			{/if}
		</section>
	</main>

	<TabBar current="log" />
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
	.offline {
		margin: 0 16px 10px;
		display: flex;
		gap: 12px;
		align-items: center;
		background: var(--ink);
		color: #fff;
		border-radius: var(--r-md);
		padding: 12px 14px;
	}
	.offline :global(svg) {
		color: var(--on-brand-hi);
		flex: none;
	}
	.offline div {
		display: flex;
		flex-direction: column;
		font-size: 15px;
	}
	.offline span {
		color: var(--on-brand);
	}
	.failed {
		margin: 10px 16px 0;
		background: var(--danger);
		color: #fff;
		font-weight: 700;
		border-radius: 12px;
		padding: 10px 14px;
	}
	.elsewhere {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: 56px;
		margin-bottom: 10px;
		padding: 8px 14px;
		border-radius: 12px;
		background: var(--danger-tint);
		color: var(--ink);
		font-size: 15px;
		text-decoration: none;
	}
	.elsewhere span {
		flex: 1;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.elsewhere :global(svg),
	.elsewhere strong {
		color: var(--danger);
		flex: none;
	}
	.search {
		margin: 0 16px;
		display: flex;
		align-items: center;
		gap: 8px;
		min-height: 52px;
		padding: 0 14px;
		border-radius: 12px;
		background: var(--surface);
		border: 1.5px solid var(--line-strong);
		color: var(--ink-2);
	}
	.search input {
		border: 0;
		outline: 0;
		min-height: 48px;
		padding: 0;
		font-size: 17px;
		flex: 1;
		min-width: 0;
		background: transparent;
	}
	main {
		flex: 1;
		min-height: 0;
		overflow-y: auto;
		padding: 12px 16px 16px;
	}
	.list {
		list-style: none;
		margin: 0;
		padding: 2px 14px;
		background: var(--surface);
		border: 1px solid var(--line);
		border-radius: var(--r-lg);
	}
	.list li + li {
		border-top: 1px solid var(--tint);
	}
	.gone {
		margin-bottom: 16px;
	}
	.gone h2 {
		margin: 0 0 8px;
		font-size: 17px;
	}
	div.row {
		cursor: default;
	}
	.row {
		width: 100%;
		display: flex;
		align-items: center;
		gap: 12px;
		min-height: 64px;
		border: 0;
		background: none;
		text-align: left;
		padding: 6px 0;
		cursor: pointer;
	}
	.t {
		font-size: 14px;
		font-weight: 700;
		color: var(--ink-2);
		width: 44px;
		flex: none;
	}
	.who {
		display: flex;
		flex-direction: column;
		flex: 1;
		min-width: 0;
	}
	.name {
		font-weight: 800;
		font-size: 17px;
	}
	.nr {
		font-weight: 600;
		color: var(--ink-2);
	}
	.track {
		font-size: 13px;
		color: var(--ink-2);
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.pts {
		font-family: var(--font-display);
		font-weight: 800;
		font-size: 22px;
		white-space: nowrap;
	}
	.sync {
		width: 30px;
		height: 30px;
		border-radius: 50%;
		display: flex;
		align-items: center;
		justify-content: center;
		flex: none;
	}
	.sync.synced {
		background: var(--ok-tint);
		color: var(--brand-2);
	}
	.sync.pending {
		background: var(--warn-tint);
		color: var(--warn-ink);
	}
	.sync.conflict,
	.sync.problem,
	.sync.review {
		background: #fde2de;
		color: var(--danger);
	}
	.inline-alert {
		background: var(--danger-tint);
		border-radius: 12px;
		padding: 10px 12px;
		margin-bottom: 10px;
	}
	.inline-alert p,
	.review {
		margin: 0 0 8px;
		font-size: 15px;
	}
	.review {
		color: var(--danger);
		font-weight: 700;
		padding-bottom: 6px;
	}
	.actions {
		display: flex;
		flex-wrap: wrap;
		gap: 8px;
	}
	.confirm-q {
		flex-basis: 100%;
		margin: 0 0 4px;
		font-weight: 700;
	}
	.phone-opts {
		margin: 28px 0 0;
		padding-top: 16px;
		border-top: 1px solid var(--line);
		display: grid;
		gap: 10px;
	}
	.phone-opts h2 {
		margin: 0;
		font-size: 17px;
	}
	.sun {
		display: flex;
		align-items: center;
		gap: 14px;
		min-height: var(--tap, 48px);
		font-size: 15px;
	}
	.sun input {
		width: 28px;
		height: 28px;
		flex: none;
	}
	.muted-s {
		color: var(--ink-2);
		font-size: 13px;
	}
	.forget {
		margin: 28px 0 8px;
		padding-top: 16px;
		border-top: 1px solid var(--line);
		display: grid;
		gap: 10px;
	}
	.forget h2 {
		margin: 0;
		font-size: 17px;
	}
	.forget p {
		margin: 0;
		color: var(--ink-2);
		font-size: 14px;
	}
	.forget .confirm {
		display: grid;
		gap: 8px;
	}
	.forget .confirm p {
		color: var(--ink);
	}
	.btn-forget {
		min-height: var(--tap, 48px);
		border-radius: 12px;
		border: 1.5px solid var(--line-strong);
		background: var(--surface);
		color: var(--ink);
		font: inherit;
		font-weight: 800;
		cursor: pointer;
	}
	.btn-forget.danger {
		background: var(--danger, #b42318);
		border-color: var(--danger, #b42318);
		color: #fff;
	}
	.expand {
		padding: 0 0 12px 56px;
	}
	.act {
		flex: 1;
		min-height: 56px;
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
		padding: 0 18px;
		color: var(--danger);
	}
	.act.correct {
		flex-basis: 100%;
	}
	.elsewhere.decide {
		padding: 8px 12px;
	}
	.empty {
		color: var(--ink-2);
		font-size: 16px;
		text-align: center;
		margin-top: 40px;
	}
</style>
