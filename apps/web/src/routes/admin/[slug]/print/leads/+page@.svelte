<script lang="ts">
	import '#lib/ui/patrols/print.css';
	import { enhance } from '$app/forms';
	import PrintBar from '#lib/ui/patrols/PrintBar.svelte';
	import PrintEventLogo from '#lib/ui/brand/PrintEventLogo.svelte';
	import ScouternaLogo from '#lib/ui/brand/ScouternaLogo.svelte';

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
			<section class="sheet lead" aria-label="Kod för kontrollansvarig {s.code} {s.name}" data-testid="lead-sheet">
				<header>
					<div class="ev">
						<PrintEventLogo logo={data.branding.eventLogo} mm={24} />
						<span class="comp">{data.competition.name}</span>
					</div>
					<ScouternaLogo print />
				</header>
				<p class="mark"><strong>Kontrollansvarig</strong> Sätt inte upp på kontrollen</p>
				<h1>{s.code} · {s.name}</h1>
				<div class="qr">
					<!-- eslint-disable-next-line svelte/no-at-html-tags -- server-generated SVG from qrcode -->
					{@html s.qr}
				</div>
				<div class="how">
					<p><strong>Skanna med mobilkameran</strong> för att gå med som kontrollansvarig på {s.name}. Inget konto behövs.</p>
					<p>
						Du rapporterar som alla andra på kontrollen, och kan också avgöra konflikter och rätta poäng där. Dela bara koden med dem som ska vara
						kontrollansvariga.
					</p>
				</div>
			</section>
		{/each}
	</div>
</div>

<style>
	.lead {
		padding: 18mm;
		gap: 9mm;
	}
	.lead header {
		display: flex;
		justify-content: space-between;
		align-items: flex-start;
	}
	.ev {
		display: flex;
		flex-direction: column;
		gap: 3mm;
	}
	.comp {
		font-weight: 700;
		font-size: 14pt;
	}
	.mark {
		margin: 0;
		padding: 6mm 8mm;
		border: 1.5mm solid #000000;
		font-size: 20pt;
		line-height: 1.2;
	}
	.mark strong {
		display: block;
		font-family: var(--font-display);
		font-size: 38pt;
		line-height: 1.1;
	}
	h1 {
		font-size: 28pt;
		line-height: 1.05;
		overflow-wrap: anywhere;
	}
	.qr {
		width: 76mm;
		height: 76mm;
		flex: none;
	}
	.qr :global(svg) {
		width: 100%;
		height: 100%;
		display: block;
	}
	.how {
		margin-top: auto;
		border-top: 3px solid #000000;
		padding-top: 6mm;
		font-size: 15pt;
	}
	.how p {
		margin: 0 0 3mm;
	}
	.stack {
		display: flex;
		flex-direction: column;
		gap: 10px;
	}
</style>
