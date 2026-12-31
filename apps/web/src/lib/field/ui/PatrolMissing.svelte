<script lang="ts">
	/** Instead of a page about a patrol that is not in the pack. */
	import type { Snippet } from 'svelte';
	let { nr, gone, back, children }: { nr: string | undefined; /** It was there when the page was opened. */ gone: boolean; back: string; children?: Snippet } =
		$props();
</script>

<main class="missing" data-testid="patrol-missing">
	<h1>Patrull {nr} {gone ? 'är borttagen' : 'finns inte'}</h1>
	<div role="alert">
		{@render children?.()}
		<p>{gone ? 'Den har tagits bort ur tävlingen.' : 'Den kan vara borttagen ur tävlingen.'} Kontakta tävlingsledningen om det är fel.</p>
	</div>
	<a class="btn btn-primary" href={back}>Tillbaka</a>
</main>

<style>
	.missing {
		flex: 1;
		display: flex;
		flex-direction: column;
		gap: 16px;
		align-items: center;
		justify-content: center;
		padding: 24px;
		text-align: center;
	}
	p {
		margin: 0;
		font-size: 17px;
		max-width: 32ch;
	}
</style>
