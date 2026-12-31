<script lang="ts">
	import { MAX_MEMBERS, type RawMember } from '#lib/registration/rules.ts';
	import { fullName } from '#lib/patrolLeader.ts';

	/**
	 * Member rows (first + last name only), one of them marked as patrol leader. Posts repeated
	 * `memberId` / `firstName` / `lastName` fields, and `leader`: the marked row's place in the list.
	 */
	let { members = $bindable(), errors = {} }: { members: RawMember[]; errors?: Record<string, string> } = $props();
	const blank = (): RawMember => ({ firstName: '', lastName: '', isLeader: false });

	function add() {
		if (members.length < MAX_MEMBERS) members.push(blank());
		queueMicrotask(() => document.getElementById(`m-first-${members.length - 1}`)?.focus());
	}
	function remove(i: number) {
		members.splice(i, 1);
		if (members.length === 0) members.push(blank());
	}
	function lead(i: number) {
		for (const [j, m] of members.entries()) m.isLeader = j === i;
	}
</script>

<ol class="members">
	{#each members as m, i (i)}
		{@const err = errors[`member_${i}_firstName`] ?? errors[`member_${i}_lastName`]}
		<li class="member">
			<span class="nr" aria-hidden="true">{i + 1}</span>
			<div class="names">
				<input type="hidden" name="memberId" value={m.id ?? ''} />
				<div class="field">
					<label for="m-first-{i}" class="sr-only">Förnamn scout {i + 1}</label>
					<input
						id="m-first-{i}"
						name="firstName"
						placeholder="Förnamn"
						autocomplete="off"
						bind:value={m.firstName}
						aria-invalid={errors[`member_${i}_firstName`] ? 'true' : undefined}
						aria-describedby={err ? `m-err-${i}` : undefined}
					/>
				</div>
				<div class="field">
					<label for="m-last-{i}" class="sr-only">Efternamn scout {i + 1}</label>
					<input
						id="m-last-{i}"
						name="lastName"
						placeholder="Efternamn"
						autocomplete="off"
						bind:value={m.lastName}
						aria-invalid={errors[`member_${i}_lastName`] ? 'true' : undefined}
						aria-describedby={err ? `m-err-${i}` : undefined}
					/>
				</div>
				{#if err}<span class="error-text" id="m-err-{i}">{err}</span>{/if}
				<label class="lead" class:on={m.isLeader}>
					<input
						type="radio"
						name="leader"
						value={i}
						checked={m.isLeader}
						onchange={() => lead(i)}
						aria-label="Patrulledare: {fullName(m) || `scout ${i + 1}`}"
						aria-describedby={errors.leader ? 'm-err-leader' : undefined}
					/>
					Patrulledare
				</label>
			</div>
			<button type="button" class="btn btn-ghost rm" onclick={() => remove(i)} aria-label="Ta bort scout {i + 1}{m.firstName ? ` (${m.firstName})` : ''}">
				<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true"
					><path d="M6 6l12 12M18 6L6 18" /></svg
				>
			</button>
		</li>
	{/each}
</ol>
{#if errors.leader}<p class="error-text" id="m-err-leader" role="alert">{errors.leader}</p>{/if}
{#if errors.members}<p class="error-text" role="alert">{errors.members}</p>{/if}
<button type="button" class="btn add" onclick={add} disabled={members.length >= MAX_MEMBERS}>
	<svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"
		><path d="M12 5v14M5 12h14" /></svg
	>
	Lägg till scout
</button>

<style>
	.members {
		list-style: none;
		margin: 0;
		padding: 0;
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
	.member {
		display: flex;
		gap: 10px;
		align-items: flex-start;
	}
	.nr {
		flex: none;
		width: 30px;
		height: var(--tap);
		display: flex;
		align-items: center;
		justify-content: center;
		font-family: var(--font-display);
		font-weight: 800;
		color: var(--ink-3);
	}
	.names {
		flex: 1;
		min-width: 0;
		display: grid;
		grid-template-columns: 1fr 1fr;
		gap: 8px;
	}
	.names .error-text {
		grid-column: 1 / -1;
	}
	.lead {
		grid-column: 1 / -1;
		justify-self: start;
		display: inline-flex;
		align-items: center;
		gap: 8px;
		min-height: var(--tap);
		padding-right: 10px;
		color: var(--ink-2);
		font-weight: 600;
		cursor: pointer;
	}
	.lead.on {
		color: var(--ink);
		font-weight: 800;
	}
	.lead input {
		width: 22px;
		height: 22px;
		accent-color: var(--brand);
	}
	.rm {
		flex: none;
		width: var(--tap);
		padding: 0;
		color: var(--ink-3);
	}
	.rm:hover {
		color: var(--danger);
	}
	.add {
		align-self: flex-start;
		border-style: dashed;
	}
	[aria-invalid='true'] {
		border-color: var(--danger);
	}
	@media (max-width: 360px) {
		.names {
			grid-template-columns: 1fr;
		}
	}
</style>
