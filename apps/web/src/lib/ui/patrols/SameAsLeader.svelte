<script lang="ts">
	/** "Samma som patrulledare" beside a contact. Ticked, the form leaves out its own field for the name. */
	let { checked = $bindable(), leader }: { checked: boolean; leader: string } = $props();
</script>

<div class="same">
	<label>
		<input type="checkbox" name="contactIsLeader" bind:checked />
		Samma som patrulledare
	</label>
	{#if checked}
		<p data-testid="contact-is-leader">
			{#if leader}<strong>{leader}</strong> är kontaktperson.{:else}Välj först vem av scouterna som är patrulledare.{/if}
		</p>
	{/if}
</div>

<style>
	label {
		display: flex;
		align-items: center;
		gap: 10px;
		min-height: var(--tap);
		font-weight: 700;
		cursor: pointer;
	}
	input {
		flex: none;
		width: 22px;
		height: 22px;
		accent-color: var(--brand);
	}
	p {
		margin: 0;
		overflow-wrap: anywhere;
	}
</style>
