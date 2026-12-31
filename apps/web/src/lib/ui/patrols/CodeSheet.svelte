<script lang="ts">
	import type { Snippet } from 'svelte';
	import PrintEventLogo from '#lib/ui/brand/PrintEventLogo.svelte';
	import ScouternaLogo from '#lib/ui/brand/ScouternaLogo.svelte';

	/** One A4 with a station's code, to hand out. `who`: the heading that keeps the two kinds of sheet apart. */
	let {
		who,
		station,
		competition,
		eventLogo,
		children,
		...rest
	}: {
		who: string;
		station: { code: string; name: string; qr: string };
		competition: string;
		eventLogo: Parameters<typeof PrintEventLogo>[1]['logo'];
		children: Snippet;
		'aria-label': string;
		'data-testid': string;
	} = $props();
</script>

<section class="sheet codes" {...rest}>
	<header>
		<div class="ev">
			<PrintEventLogo logo={eventLogo} mm={24} />
			<span class="comp">{competition}</span>
		</div>
		<ScouternaLogo print />
	</header>
	<p class="mark"><strong>{who}</strong> Sätt inte upp på kontrollen</p>
	<h1>{station.code} · {station.name}</h1>
	<div class="qr">
		<!-- eslint-disable-next-line svelte/no-at-html-tags -- server-generated SVG from qrcode -->
		{@html station.qr}
	</div>
	<div class="how">{@render children()}</div>
</section>

<style>
	.codes {
		padding: 18mm;
		gap: 9mm;
	}
	.codes header {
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
	.how :global(p) {
		margin: 0 0 3mm;
	}
</style>
