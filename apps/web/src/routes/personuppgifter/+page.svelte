<script lang="ts">
	import PublicShell from '#lib/ui/public/PublicShell.svelte';

	let { data } = $props();
	const org = $derived(data.competition?.organiser ?? 'organisationen som arrangerar tävlingen');
	const op = $derived(data.operator.name ?? 'driftansvarig för scouttavling.se');
</script>

<svelte:head>
	<title>Personuppgifter · scouttavling.se</title>
</svelte:head>

<PublicShell
	title="Personuppgifter"
	eyebrow={data.competition?.name ?? 'scouttavling.se'}
	href={data.competition ? `/t/${data.competition.slug}` : null}
	branding={data.branding}
>
	<article class="prose" data-testid="privacy">
		<h1>Så hanterar vi personuppgifter</h1>
		<p class="lead">
			{#if data.competition}<strong>{data.competition.name}</strong> arrangeras av <strong>{org}</strong>.{/if}
			Här står vilka uppgifter som sparas, varför, vem som ser dem och hur länge.
		</p>

		<h2>Vem ansvarar?</h2>
		<p>
			<strong>Personuppgiftsansvarig</strong> är {org}. Det är dit du vänder dig med frågor eller om du vill se, rätta eller ta bort uppgifter.
			<strong>Personuppgiftsbiträde</strong> är {op}, som driver tjänsten åt arrangören{#if data.operator.email}
				(<a href="mailto:{data.operator.email}">{data.operator.email}</a>){/if}.
		</p>

		<h2>Vilka uppgifter och varför</h2>
		<ul>
			<li><strong>Patrullen:</strong> namn, kår, klass, poäng och var den har varit under tävlingen, för att genomföra tävlingen och visa resultat.</li>
			<li>
				<strong>Scouterna i patrullen:</strong> för- och efternamn, kår och vem av dem som är patrulledare. Vi sparar aldrig personnummer, födelsedatum eller ålder.
			</li>
			<li>
				<strong>Kontaktperson:</strong> namn, telefon och e-post, så att arrangören kan nå patrullen före och under tävlingen. Kontaktpersonen kan vara patrulledaren
				eller någon utanför patrullen.
			</li>
			<li><strong>Funktionärer:</strong> förnamn (det man skriver när man går med) och vilken kontroll man rapporterar från.</li>
			<li><strong>Arrangörer:</strong> namn, medlemsnummer, e-post och kårtillhörighet från ScoutID, för inloggning och behörigheter.</li>
			<li data-testid="privacy-representatives">
				<strong>Företrädare för organisationer utanför Scoutnet:</strong> medlemsnummer, vem som lade till dem och när, för att veta vem som får arrangera tävlingar
				åt organisationen. Numret sparas även innan personen har loggat in.
			</li>
		</ul>
		<p>Rättslig grund är arrangörens berättigade intresse av att genomföra tävlingen som anmälan gäller.</p>

		<h2>Vem ser vad</h2>
		<ul>
			<li><strong>Alla:</strong> patrullens namn, kår, klass och resultat (resultatsidan och arkivet).</li>
			<li><strong>Arrangörer och tävlingsledning:</strong> allt ovan.</li>
			<li>
				<strong>Funktionärer vid start och mål:</strong> kontaktpersonens namn och telefon, för att kunna ringa om något händer på banan. Övriga funktionärer ser
				bara patrullens nummer, namn och kår.
			</li>
			<li><strong>Borttagna patruller och scouter:</strong> bara tävlingens ägare och arrangörer.</li>
			<li><strong>Företrädares namn och medlemsnummer:</strong> organisationens andra företrädare och de som driver tjänsten.</li>
			<li><strong>Följ-länken:</strong> var patrullen är och hur det går, men inga namn på scouterna eller kontaktuppgifter.</li>
		</ul>
		<p>
			Uppgifterna säljs inte och lämnas inte till någon annan. Tjänsten har ingen annonsering eller statistikspårning, och den enda kakan är inloggningen för
			arrangörer.
		</p>

		<h2>Hur länge</h2>
		<ul>
			<li>
				Efter tävlingen tar en av tävlingens ägare bort personuppgifterna. Det görs för hand och sker inte av sig självt. Kvar i arkivet finns patrullens namn,
				kår, klass och resultat.
			</li>
			<li data-testid="privacy-removed">
				När en patrull eller en scout tas bort ur tävlingen döljs uppgifterna, men de sparas så att arrangören kan rätta ett misstag. De raderas när tävlingens
				personuppgifter tas bort. Du kan be arrangören att radera dem tidigare.
			</li>
			<li>
				Säkerhetskopior: raderade uppgifter finns kvar i kopiorna på servern i ett dygn och i externa kopior i högst åtta veckor. Därefter är de borta även där.
			</li>
			<li>Funktionärernas telefoner glömmer tävlingen när behörigheten kopplas från eller går ut, senast en vecka efter tävlingen.</li>
			<li>Arrangörers konton finns kvar så länge de används.</li>
			<li>Företrädares medlemsnummer finns kvar så länge personen företräder organisationen.</li>
		</ul>

		<h2>Dina rättigheter</h2>
		<p>
			Du har rätt att få veta vilka uppgifter som finns om dig, få dem rättade eller raderade och invända mot behandlingen. Kontaktpersonen kan själv ändra
			uppgifterna via patrullens länk fram till att anmälan stänger. Kontakta annars {org}: arrangören kan ta ut alla uppgifter om patrullen som fil, rätta dem
			och radera dem.
		</p>
		<p data-testid="privacy-delete">
			<strong>Radera innan tävlingens personuppgifter tas bort:</strong> säg till arrangören att uppgifterna ska raderas permanent. En av tävlingens ägare kan göra
			det för en scout eller för hela patrullen, även under tävlingen, och då går uppgifterna inte att återställa. När en enskild scout raderas finns funktionärernas
			kommentarer om patrullen kvar tills tävlingens personuppgifter tas bort.
		</p>
		<p>Du kan också klaga hos Integritetsskyddsmyndigheten (IMY).</p>
	</article>
</PublicShell>

<style>
	.prose {
		display: grid;
		gap: 10px;
		max-width: 680px;
		line-height: 1.55;
	}
	.prose h1 {
		margin: 0;
		font-size: 28px;
	}
	.prose h2 {
		margin: 14px 0 0;
		font-size: 19px;
	}
	.prose p,
	.prose ul {
		margin: 0;
	}
	.prose ul {
		padding-left: 20px;
		display: grid;
		gap: 6px;
	}
	.lead {
		font-size: 17px;
	}
</style>
