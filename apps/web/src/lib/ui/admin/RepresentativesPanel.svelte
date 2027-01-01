<script lang="ts">
	import { enhance } from '$app/forms';

	/**
	 * Who represents an organisation outside Scoutnet, for themselves and for site admins. Actions on both pages: `add`
	 * and `remove` (#lib/server/representativeActions.ts). The server decides who must be left; this only explains it.
	 */
	interface Representative {
		id: string;
		memberNo: string;
		name: string | null;
		suspended: boolean;
		addedBy: string | null;
		addedAt: Date;
	}
	let {
		representatives,
		form,
		myMemberNo = '',
		siteAdmin = false
	}: {
		representatives: Representative[];
		form: unknown;
		myMemberNo?: string;
		siteAdmin?: boolean;
	} = $props();

	let confirming = $state<string | null>(null);
	let memberNo = $state('');
	let reason = $state('');
	const f = $derived(form as null | { ok?: boolean; message?: string; errors?: Record<string, string>; memberNo?: string });
	const errors = $derived(f?.errors ?? {});
	$effect(() => {
		if (f?.errors && f.memberNo) memberNo = f.memberNo;
	});

	const at = (d: Date) => d.toLocaleString('sv-SE', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Europe/Stockholm' });
	const isMe = (r: Representative) => !siteAdmin && r.memberNo === myMemberNo;
	const whyMustStay = (r: Representative) => {
		const left = representatives.filter((x) => x.id !== r.id);
		if (siteAdmin) return left.length ? null : 'Organisationen måste ha minst en företrädare. Lägg till en ny innan du tar bort den här.';
		return left.some((x) => x.name && !x.suspended)
			? null
			: 'Du är den enda som kan logga in och företräda organisationen. Du kan ta bort dig själv när någon annan har loggat in.';
	};
	const done =
		() =>
		async ({ update, result }: { update: (o?: { reset?: boolean }) => Promise<void>; result: { type: string } }) => {
			await update({ reset: false });
			if (errors.reason) document.getElementById('rep-reason')?.focus();
			if (result.type !== 'success') return;
			confirming = null;
			memberNo = '';
			reason = '';
		};
</script>

<div class="panel">
	{#if siteAdmin}
		<div class="field">
			<label for="rep-reason">Anledning (krävs, minst 10 tecken)</label>
			<textarea
				id="rep-reason"
				rows="2"
				maxlength="500"
				bind:value={reason}
				aria-invalid={!!errors.reason}
				aria-describedby={errors.reason ? 'err-reason help-reason' : 'help-reason'}></textarea>
			{#if errors.reason}<span class="error-text" role="alert" id="err-reason">{errors.reason}</span>{/if}
			<span class="muted small" id="help-reason"
				>Gäller både att lägga till och att ta bort. Sparas i händelseloggen och kan aldrig ändras. Skriv inte medlemsnummer.</span
			>
		</div>
	{/if}

	<ul class="people" data-testid="representatives">
		{#each representatives as r (r.id)}
			{@const stays = whyMustStay(r)}
			{@const who = r.name ?? `medlemsnr ${r.memberNo}`}
			<li data-testid="representative-{r.memberNo}">
				<div class="who">
					<span class="name">
						{#if r.name}
							{#if siteAdmin}<a href="/site-admin/u/{r.memberNo}"><strong>{r.name}</strong></a>{:else}<strong>{r.name}{isMe(r) ? ' (du)' : ''}</strong>{/if}
							{#if r.suspended}<span class="pill pill-bad">Avstängd</span>{/if}
						{:else}
							<span class="pill pill-warn">Ingen har loggat in med numret</span>
						{/if}
						<span>Medlemsnr {r.memberNo}</span>
					</span>
					<span class="muted small">Tillagd av {r.addedBy ?? 'någon vars konto är borttaget'} {at(r.addedAt)}</span>
				</div>
				<button
					type="button"
					class="btn btn-ghost sm danger"
					disabled={!!stays}
					aria-label={isMe(r) ? 'Ta bort mig' : `Ta bort ${who}`}
					aria-describedby={stays ? `stays-${r.id}` : undefined}
					onclick={() => (confirming = confirming === r.id ? null : r.id)}>{isMe(r) ? 'Ta bort mig' : 'Ta bort'}</button
				>
				{#if stays}<span class="muted small full" id="stays-{r.id}" data-testid="must-stay">{stays}</span>{/if}
				{#if confirming === r.id && !stays}
					<form method="POST" action="?/remove" class="confirm full" aria-label="Bekräfta" use:enhance={done}>
						<input type="hidden" name="representative" value={r.id} /><input type="hidden" name="reason" value={reason} />
						<p>
							{#if isMe(r)}
								<strong>Ta bort dig själv?</strong> Du kan inte längre skapa tävlingar för organisationen. En annan företrädare kan lägga till dig igen.
							{:else}
								<strong>Ta bort {who}?</strong> Personen kan inte längre skapa tävlingar för organisationen. Det gäller direkt. Tävlingar som redan finns ändras inte.
							{/if}
						</p>
						<button class="btn btn-primary sm danger-bg">Ja, ta bort</button>
						<button type="button" class="btn btn-ghost sm" onclick={() => (confirming = null)}>Avbryt</button>
					</form>
				{/if}
			</li>
		{/each}
	</ul>
	{#if errors.representative}<p class="error-text" role="alert">{errors.representative}</p>{/if}
	{#if f?.ok && f.message}<p class="done" role="status">{f.message}</p>{/if}

	<form method="POST" action="?/add" class="add" use:enhance={done} novalidate>
		<input type="hidden" name="reason" value={reason} />
		<div class="field grow">
			<label for="rep-member">Lägg till med medlemsnummer</label>
			<input
				id="rep-member"
				name="memberNo"
				inputmode="numeric"
				autocomplete="off"
				bind:value={memberNo}
				aria-invalid={!!errors.memberNo}
				aria-describedby={errors.memberNo ? 'err-memberNo help-member' : 'help-member'}
			/>
		</div>
		<button class="btn btn-accent">Lägg till företrädare</button>
		{#if errors.memberNo}<span class="error-text full" role="alert" id="err-memberNo">{errors.memberNo}</span>{/if}
		<span class="muted small full" id="help-member">Personens nummer i Scoutnet. Personen behöver inte ha loggat in här än.</span>
	</form>
</div>

<style>
	.panel {
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.people {
		list-style: none;
		margin: 0;
		padding: 0;
	}
	li {
		display: flex;
		flex-wrap: wrap;
		gap: 8px 12px;
		align-items: center;
		padding: 12px 0;
		border-top: 1px solid var(--line);
	}
	.who {
		display: flex;
		flex-direction: column;
		gap: 4px;
		flex: 1 1 240px;
		min-width: 0;
		overflow-wrap: anywhere;
	}
	.name {
		display: flex;
		flex-wrap: wrap;
		gap: 4px 12px;
		align-items: center;
	}
	.name a {
		display: inline-flex;
		align-items: center;
		min-height: 48px;
	}
	.sm {
		min-height: 48px;
		font-size: 14px;
		padding-inline: 12px;
	}
	.danger {
		color: var(--danger);
	}
	.danger-bg {
		background: var(--danger);
		border-color: var(--danger);
	}
	.small {
		font-size: 13px;
	}
	.full {
		flex-basis: 100%;
	}
	.confirm {
		background: var(--tint);
		border-radius: var(--r-md);
		padding: 12px 14px;
		display: flex;
		flex-wrap: wrap;
		gap: 10px 8px;
	}
	.confirm p {
		margin: 0;
		flex-basis: 100%;
		overflow-wrap: anywhere;
	}
	.add {
		display: flex;
		flex-wrap: wrap;
		gap: 10px;
		align-items: flex-end;
		border-top: 1px solid var(--line);
		padding-top: 14px;
	}
	.grow {
		flex: 1 1 200px;
	}
	.done {
		margin: 0;
		font-weight: 700;
	}
	textarea {
		min-height: 64px;
	}
	button:disabled {
		opacity: 0.45;
		cursor: not-allowed;
	}
	[aria-invalid='true'] {
		border-color: var(--danger);
	}
</style>
