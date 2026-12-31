<script lang="ts">
	import './prep.css';
	import { enhance } from '$app/forms';
	import { listed } from '#lib/words.ts';
	import type { RemovalAnswer, Undo } from './removal.ts';

	/**
	 * What just happened to a removed patrol or member (`answer`), or what was just removed and can be undone.
	 * Posts to the page it is on, which must have `restoreActions` (patrols/removal.server.ts).
	 */
	let { answer, undo = null }: { answer?: RemovalAnswer | null; undo?: Undo | null } = $props();

	let box = $state<HTMLElement>();
	// The button that was pressed may be far down the page, or gone.
	$effect(() => {
		if (answer) box?.focus();
	});
</script>

{#if answer}
	<div
		class="notice"
		class:notice-warn={answer.tone === 'warn'}
		role={answer.tone === 'warn' ? 'alert' : 'status'}
		tabindex="-1"
		bind:this={box}
		data-testid="removal-answer"
	>
		<span>{answer.text}</span>
		{#if answer.full}
			<form method="POST" action="?/restorePatrol" use:enhance>
				<input type="hidden" name="id" value={answer.full} />
				<input type="hidden" name="anyway" value="1" />
				<button class="btn">Återställ ändå</button>
			</form>
		{/if}
	</div>
{:else if undo}
	<div class="notice" role="status" data-testid="undo">
		{#if undo.kind === 'told'}
			<span
				>{undo.count === 1 ? 'En medlem är borttagen' : `${undo.count} medlemmar är borttagna`}. En ägare eller arrangör kan återställa {undo.count === 1
					? 'medlemmen'
					: 'dem'}.</span
			>
		{:else}
			<span>
				{#if undo.kind === 'patrol'}Patrull {undo.number} {undo.name} är borttagen.
				{:else}{listed(undo.members)} är {undo.members.length === 1 ? 'borttagen' : 'borttagna'} från patrull {undo.number} {undo.name}.{/if}
			</span>
			<form method="POST" action="?/{undo.kind === 'patrol' ? 'restorePatrol' : 'restoreMembers'}" use:enhance>
				{#each undo.ids as id (id)}<input type="hidden" name="id" value={id} />{/each}
				<button class="btn">Ångra</button>
			</form>
		{/if}
	</div>
{/if}

<style>
	span {
		overflow-wrap: anywhere;
	}
	.notice:focus {
		outline: none;
	}
</style>
