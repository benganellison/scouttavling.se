<script lang="ts">
	/** A comment on a report, on the score page and in a conflict: same limit and same advice. */
	import { NOTE_MAX } from '../protocol.ts';
	let { value = $bindable(''), label, help, autofocus = false }: { value?: string; label: string; help: string; autofocus?: boolean } = $props();
	const id = $props.id();
</script>

<label class="note">
	<span class="label">{label}</span>
	<!-- svelte-ignore a11y_autofocus -->
	<textarea bind:value rows="2" maxlength={NOTE_MAX} aria-describedby="{id}-help" {autofocus}></textarea>
	<span class="help" id="{id}-help">{help} Skriv inte namn eller något om hälsa.</span>
</label>

<style>
	.note {
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
</style>
