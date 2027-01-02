# Funktioner

What scouttavling.se does, feature by feature, with videos and pictures. All data is invented. The names of the features are in Swedish, as in the app. Terms: [GLOSSARY.md](../GLOSSARY.md).

- **Före tävlingen:** [Organisation utanför Scoutnet](#organisation-utanför-scoutnet) · [Byta arrangerande organisation](#byta-arrangerande-organisation) · [Anmälan](#anmälan) · [Patrulledare](#patrulledare) · [Importera patruller](#importera-patruller) · [Ta bort och återställ](#ta-bort-och-återställ) · [Fördela start](#fördela-start) · [Utskrifter](#utskrifter) · [Eget utseende](#tävlingens-eget-utseende)
- **Tävlingsdagen:** [Poäng på kontrollen](#poäng-på-kontrollen-även-utan-täckning) · [Mål](#mål-med-flera-delar) · [Olika rapporter](#när-två-rapporter-skiljer-sig) · [Kontrollansvarig](#kontrollansvarig) · [Ledningscentralen](#ledningscentralen-live) · [Följ patrullen](#följ-patrullen-och-liveresultat)
- **Efter tävlingen:** [Prisutdelning](#prisutdelning-på-storbild) · [Statistik](#statistik) · [Skapa nästa år](#skapa-nästa-år) · [Ta bort personuppgifter](#ta-bort-personuppgifter)

## Före tävlingen

### Organisation utanför Scoutnet

An association that isn't in Scoutnet, such as a cooperation between a few kårer, can arrange competitions too. A site admin adds it and names the first person who represents it. That person finds it in the list when creating a competition, also at their first login and without belonging to a kår.

https://github.com/user-attachments/assets/072d9d79-2286-42ce-8ae6-f1cc3add485f

The association is shown as arranger on the competition's pages, and as responsible for the participants' personal data in the privacy notice. Only those who represent it can choose it. They reach a page for it from their list of competitions, where they add and remove each other by member number, also people who haven't logged in yet. Representatives can't remove themselves if nobody else who can log in is left. A site admin sees which organisations nobody can act for, and can help.

If the association changes its name, a site admin renames it. Its series and its competitions that aren't closed show the new name at once, and the site admin chooses whether closed ones keep the old. A wrongly typed organisation number can be corrected without changing anything else.

An association that no longer arranges competitions can be stopped. It can't be chosen for new competitions or series, but those it already has work as before and still show its name. Whoever creates next year's competition from one of them is told why, and chooses another organisation from their own list. A site admin can open it again, and its representatives can then choose it at once.

https://github.com/user-attachments/assets/b5258384-51ba-4b15-b09c-8aa23e72839c

### Byta arrangerande organisation

If the wrong organisation is shown as arranger, an owner of the competition changes it in the settings, to one of their own kårer or an organisation they represent. Organisers see which it is and whom to ask, and can still save the other settings. If the owners can't do it themselves, a site admin can do it for them, with a reason. The audit log shows every change, with the organisation before and after.

https://github.com/user-attachments/assets/a43d2c8e-6d31-499e-89c1-e46a24d207bc

### Anmälan

A patrol registers in three steps, without an account. No personnummer or birth dates are asked for. The contact gets a link for changing the registration, and a patrol pass with a QR code.

<img src="media/features/anmalan.png" width="260" alt="Anmälan i mobilen, steg 2 av 3: för- och efternamn på scouterna i patrullen.">

### Patrulledare

Every patrol that registers chooses a patrol leader among its scouts. The leader can also be the contact, with one tick instead of the name a second time. If the scout's name is corrected, the contact's name follows. If the leader leaves the patrol, another scout must take over before the change can be saved.

https://github.com/user-attachments/assets/602a365c-c138-4666-8cdb-a881c791cb75

In an import the patrol leader can be a column of its own. Organisers can save a patrol without a leader, and see that one is missing.

### Importera patruller

Patrols can be imported from a spreadsheet. It is read in the browser, and everything can be reviewed before it is saved. A file can be imported again without duplicates.

<img src="media/features/importera.png" width="640" alt="Granskning av en import: vad som behöver tittas på till vänster och patrullerna till höger.">

### Ta bort och återställ

A patrol or scout that is removed by mistake can be restored, with its scores and reports. "Ångra" is offered right after the removal, and later everything is on the page Borttagna. A volunteer who reports a removed patrol is told, and the report counts if the patrol is restored.

https://github.com/user-attachments/assets/e20e1b47-6694-4d79-bffd-c7af78870f74

The contact can remove a scout with the patrol's link, and an organiser can undo it. In an import, a row that matches a removed patrol asks whether to restore it or skip the row. Only owners can delete something permanently.

### Fördela start

Spreads the patrols over the start stations. Nothing is saved until it is confirmed.

<img src="media/features/fordela-start.png" width="640" alt="Fördela startkontroller: tre sätt att fördela och ett diagram över antalet patruller per startkontroll.">

### Utskrifter

Station signs, the volunteers' QR codes, score cards, start lists and paper protocols as a reserve.

The sign with the station's number and name is put up at the station. The QR code is on a sheet of its own, for those who will staff the station, and the station leads have another. Signs and codes are printed separately.

https://github.com/user-attachments/assets/dc1321be-925b-4499-8310-169f191c9be6

<img src="media/features/poangkort.png" width="640" alt="Poängkort för utskrift, med patrullens nummer, QR-kod och en ruta per kontroll.">

### Tävlingens eget utseende

Each competition gets its own logo, accent colour and cover image.

https://github.com/user-attachments/assets/a90eeadc-7c25-4b93-9bdf-9043a9cea715

## Tävlingsdagen

### Poäng på kontrollen, även utan täckning

The volunteer joins with a QR code, without an account. Scores are saved on the phone and sent when there is coverage.

https://github.com/user-attachments/assets/2e40cf91-ab10-459e-a3ca-e27b62998f0d

If the volunteer has already reported the patrol, the app asks which report was for the wrong patrol.

<img src="media/features/redan-rapporterad.png" width="260" alt="Du har redan rapporterat patrullen. Valen är Ändra poäng, Fel patrull nu och Den förra var fel patrull.">

### Mål med flera delar

One scan, and all parts on one screen.

https://github.com/user-attachments/assets/0eba7865-9958-4d7c-a732-44559ae8ee7a

### När två rapporter skiljer sig

If two volunteers report different scores for the same patrol, nothing is overwritten. Both are told and see both reports with their times. Either can write a comment, or withdraw a report that was for the wrong patrol.

https://github.com/user-attachments/assets/37e3d93f-7ecb-42bf-b94d-d93fff701c08

### Kontrollansvarig

A station lead is a volunteer who can decide conflicts and correct scores at their own station. HQ sees it, and can always change the decision.

https://github.com/user-attachments/assets/06a14fd5-5fc5-4a94-a24a-cb52bdc85197

HQ gives the role to a phone that has already joined, or hands out a separate QR code. HQ is alarmed at once if no station lead can be reached, and otherwise when a conflict has been open for 15 minutes.

https://github.com/user-attachments/assets/cf0186cb-0548-4387-9f8e-193c2b991f42

### Ledningscentralen live

HQ sees reports without reloading, corrects scores with a reason, and sends messages to the phones.

https://github.com/user-attachments/assets/a2c7683a-e966-4c85-8ac7-046dacfbca13

### Följ patrullen och liveresultat

Parents follow one patrol with a link that the contact can share. Live results are public.

<img src="media/features/folj-patrullen.png" width="260" alt="Följ patrullen: plats, poäng och vilka kontroller som är klara.">&nbsp;&nbsp;<img src="media/features/liveresultat.png" width="260" alt="Liveresultat i mobilen, med placeringar per klass.">

## Efter tävlingen

### Prisutdelning på storbild

Places are revealed one at a time. Tied patrols share a place.

https://github.com/user-attachments/assets/b4eab240-ab46-4f01-ad2e-9d9f8a7c9faf

### Statistik

Participants, points per station and registrations. The organiser and the public each have a page.

<img src="media/features/statistik.png" width="640" alt="Statistik för tävlingen: deltagare per klass och poängens fördelning per kontroll.">

### Skapa nästa år

Next year's competition starts from this year's stations, classes and settings, but without patrols and scores.

<img src="media/features/skapa-nasta-ar.png" width="640" alt="Skapa GökOpen 2028: namn, datum, anmälan och en lista över vad som följer med.">

### Ta bort personuppgifter

Removes names and contact details when the results are done, also of patrols and scouts that were removed before. Scores and places stay the same.

<img src="media/features/ta-bort-personuppgifter.png" width="640" alt="Ta bort personuppgifter: vad som tas bort, vad som sparas och en bekräftelse.">

---

The videos are recorded UATs of the features ([ADR-0015](adr/0015-new-features-get-a-recorded-uat.md)). How to record and upload them, and how the pictures are made: [media/README.md](media/README.md).
