<script lang="ts">
	import '#lib/ui/patrols/print.css';
	import PrintBar from '#lib/ui/patrols/PrintBar.svelte';
	import PrintEventLogo from '#lib/ui/brand/PrintEventLogo.svelte';
	import ScouternaLogo from '#lib/ui/brand/ScouternaLogo.svelte';

	let { data } = $props();

	/** Point size that keeps the station's code on the paper: M and W are up to 1 em wide, others about 0.72. */
	const size = (code: string) => Math.min(300, Math.floor(485 / [...code].reduce((w, c) => w + (/[MW]/i.test(c) ? 1 : 0.72), 0)));
</script>

<svelte:head><title>Kontrollskyltar · {data.competition.name}</title></svelte:head>

<div class="print-root">
	<PrintBar back="/admin/{data.competition.slug}/print" title="Kontrollskyltar" meta="{data.signs.length} sidor · A4 stående" />
	<div class="sheets">
		{#each data.signs as s (s.id)}
			<section class="sheet sign" aria-label="Skylt {s.code} {s.name}">
				<header>
					<div class="ev">
						<PrintEventLogo logo={data.branding.eventLogo} mm={24} />
						<span class="comp">{data.competition.name}</span>
					</div>
					<ScouternaLogo print />
				</header>
				<div class="code" style:font-size="{size(s.code)}pt">{s.code}</div>
				<h1 class="name">{s.name}</h1>
			</section>
		{/each}
	</div>
</div>

<style>
	.sign {
		padding: 18mm;
		gap: 8mm;
	}
	.sign header {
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
	.code {
		font-family: var(--font-display);
		font-weight: 800;
		margin-top: 14mm;
		line-height: 0.85;
		letter-spacing: -0.05em;
	}
	.name {
		font-size: 60pt;
		line-height: 1.05;
		hyphens: auto;
		overflow-wrap: anywhere;
	}
</style>
