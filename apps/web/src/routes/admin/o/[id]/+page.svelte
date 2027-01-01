<script lang="ts">
	import Topbar from '#lib/ui/admin/Topbar.svelte';
	import RepresentativesPanel from '#lib/ui/admin/RepresentativesPanel.svelte';
	import { showOrgNo } from '#lib/identityNumbers.ts';

	let { data, form } = $props();
	const o = $derived(data.organisation);
</script>

<svelte:head><title>{o.name} · Scouttävling</title></svelte:head>

<div class="page">
	<Topbar userName={data.user.name} siteAdmin={data.user.siteAdmin} />

	<header class="head">
		<div class="stack tight">
			<a class="back" href="/admin">Mina tävlingar</a>
			<span class="muted kicker">Organisation utanför Scoutnet</span>
			<h1>{o.name}</h1>
			<span class="muted">Organisationsnummer {showOrgNo(o.orgNo)}</span>
		</div>
		<a class="btn btn-accent" href="/admin/new">Ny tävling</a>
	</header>

	<section class="card sec" aria-labelledby="h-rep">
		<h2 id="h-rep">Företrädare</h2>
		<p class="muted lead">
			De här personerna kan skapa tävlingar för organisationen, och lägga till och ta bort varandra. De får ingen roll i tävlingar som någon annan har skapat.
		</p>
		<RepresentativesPanel representatives={data.representatives} myMemberNo={data.user.memberNo} {form} />
	</section>
</div>

<style>
	.page {
		max-width: 1000px;
		margin: 0 auto;
		padding: 28px 24px 64px;
		display: flex;
		flex-direction: column;
		gap: 24px;
	}
	.head {
		display: flex;
		justify-content: space-between;
		align-items: flex-end;
		gap: 16px;
		flex-wrap: wrap;
	}
	.tight {
		gap: 4px;
	}
	.back {
		display: inline-flex;
		align-items: center;
		min-height: 48px;
		font-weight: 700;
	}
	.kicker {
		font-weight: 700;
		font-size: 15px;
	}
	h1 {
		font-size: clamp(28px, 5vw, 40px);
		font-weight: 800;
		letter-spacing: -0.03em;
		overflow-wrap: anywhere;
	}
	.sec {
		padding: 22px;
		display: flex;
		flex-direction: column;
		gap: 14px;
	}
	.sec h2 {
		font-size: 22px;
		font-weight: 800;
		margin: 0;
	}
	.lead {
		margin: -6px 0 0;
	}
	@media (max-width: 480px) {
		.page {
			padding: 18px 16px 48px;
		}
	}
</style>
