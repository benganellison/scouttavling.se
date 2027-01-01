<script lang="ts">
	import '#lib/ui/patrols/print.css';
	import { enhance } from '$app/forms';
	import PrintBar from '#lib/ui/patrols/PrintBar.svelte';
	import CodeSheet from '#lib/ui/patrols/CodeSheet.svelte';

	let { data } = $props();
	const one = $derived(data.missing === 1);
</script>

<svelte:head><title>Koder för kontrollansvariga · {data.competition.name}</title></svelte:head>

<div class="print-root">
	<PrintBar
		back="/admin/{data.competition.slug}/print"
		title="Koder för kontrollansvariga"
		meta="{data.sheets.length} {data.sheets.length === 1 ? 'sida' : 'sidor'} · A4 stående"
	/>
	{#if data.missing}
		<form method="POST" action="?/createMissing" class="print-empty no-print stack" use:enhance>
			<strong>{data.missing} {one ? 'kontroll' : 'kontroller'} har ingen kod för kontrollansvariga.</strong>
			<span class="muted">Det behövs bara om någon på kontrollen ska kunna avgöra konflikter och rätta poäng.</span>
			{#if data.canManage}<div>
					<button class="btn btn-accent">{one ? 'Skapa kod för 1 kontroll' : `Skapa koder för ${data.missing} kontroller`}</button>
				</div>{/if}
		</form>
	{/if}
	<div class="sheets">
		{#each data.sheets as s (s.id)}
			<CodeSheet
				who="Kontrollansvarig"
				station={s}
				competition={data.competition.name}
				eventLogo={data.branding.eventLogo}
				aria-label="Kod för kontrollansvarig {s.code} {s.name}"
				data-testid="lead-sheet"
			>
				<p><strong>Skanna med mobilkameran</strong> för att gå med som kontrollansvarig på {s.name}. Inget konto behövs.</p>
				<p>
					Du rapporterar som alla andra på kontrollen, och kan också avgöra konflikter och rätta poäng där. Dela bara koden med dem som ska vara
					kontrollansvariga.
				</p>
			</CodeSheet>
		{/each}
	</div>
</div>

<style>
	.stack {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
</style>
