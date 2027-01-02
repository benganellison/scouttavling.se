# 05 · Competition series, yearly editions and removal of personal data

Status: built in v0.1 (2026-10-25). Decided with the product owner. Code: `apps/web/src/lib/server/series.ts`, `anonymise.ts`, `personalData.ts`, `personalDataExport.ts`, `assets.ts`, `assetStore.ts`, `#lib/brand/branding.ts`, `#lib/series/dates.ts`.

## 1. Model

| Table / column | Meaning |
|---|---|
| `series` | One competition series, e.g. GökOpen (`slug` = `gokopen`). `name`, `owner_group_kind/no/name` (the [owning organisation](../../GLOSSARY.md#people-and-roles), 04 §2.4), `created_by`, `created_at`. Owns the shared **branding**: `accent_color`, `cover_fit`, images (`asset.series_id`) and the **class colour template** `class_colors` (class name → `#rrggbb`). |
| `competition.series_id` | The series of this edition. Nullable: a competition made with "Ny tävling" → "Fristående tävling" is a one-off until someone creates its next year. |
| `competition.edition_year` | 2027 for "GökOpen 2027". |
| `competition.archive_public` | Listed under "Tidigare år" on the public series page (default true). |
| `competition.anonymised_at` | Set by "Ta bort personuppgifter". The edition is read-only from then on. |
| `asset.series_id` | Exactly one of `competition_id` (an edition's own override) and `series_id` (series branding) is set (`asset_one_owner` check). |
| `retired_link` | `token_hash → competition_id`, written when an edition's patrol links are removed, so an old `/m/…` or `/folj/…` link can say "Tävlingen är avslutad och arkiverad" without any patrol link surviving. |

A series slug is never equal to a competition slug (both live under `/t/<slug>`; checked on create, and `series` is a reserved competition slug).

### Branding resolution (one rule, one helper)

Per part (accent, cover fit, event logo, organiser logo, cover): **the edition's own value if set, else the series' value, else the Scouterna base** (Scoutblå, no images, automatic fit). The pure function is `resolveBranding()` in `#lib/brand/branding.ts` (unit-tested); every page reads branding through `loadBranding(comp)` in `#lib/server/assets.ts`, which feeds it. Class colours: a class's own colour, else the series template for that class name (case-insensitive), else the name default (`trackColors(tracks, template)`).

Organisers edit the series branding on `/admin/series/<slug>`; an edition's Inställningar → Utseende shows what is inherited ("Från serien") and only stores overrides.

### Permissions (kept simple)

A user organises a series when they are **owner or organiser of any of its editions**, or a **series member** (`series_member`, owner/organiser; `requireSeries`). Series members are managed in "Ägare och arrangörer" on the series page; the series always has at least one owner (04 §10.1). A series without member rows starts with its editions' owners/organisers (lazily, `ensureSeriesMembers`). "Skapa nästa år" carries the owners and organisers over to the new edition; HQ and start/finish roles do not (product owner confirmed 2026-10-25; the next-year form says so in one line). Those are day-of roles and are invited again per year.

**Removing personal data is owner-only.** Organisers can do everything else on a closed edition, but `/admin/<slug>/anonymise` (page and action) requires the `owner` role and answers 403 otherwise. The overview shows organisers the reminder card with "Be ägaren (namn) ta bort personuppgifterna" instead of the button. Tested in `e2e/series.e2e.ts` (test 3).

## 2. Migrations

Series are part of the single `0000_initial.sql` (all migrations before the first deploy were collapsed on 2026-10-27; nothing had been deployed, so no data needed a backfill). The earlier series backfill (one-off competitions joining a series named after their year-stripped name, branding copied to the series) is in git history if an old database ever needs it.

## 3. "Ny tävling" and "Skapa <Serie> <år+1>"

**"Ny tävling" (`/admin/new`) starts with "Är tävlingen en del av en serie?"**:

- **Fristående tävling**: as before; `series_id` null.
- **Ny tävlingsserie**: the series' name (suggested from the competition name without the year) and its address `/t/<slug>` (suggested from the name, editable). The edition year comes from the first date. The series and its first edition are created in one transaction; the series starts with the Scouterna base branding. The series slug must be free among series **and** competitions, and must differ from the edition's slug (a generated edition slug that equals it becomes `<serie>-<år>`; a typed one is an error).
- **Nytt år i en befintlig serie**: lists only series where the user is owner/organiser of an edition (`organisedSeries`). The summary shows the year it would create (`<serie> <senaste år + 1>`), what is copied, and the **inherited series branding** (accent, logo, cover, class colours). "Fortsätt" opens the next-year form below with the series' newest edition as the source. *Why hand over instead of pre-filling the wizard:* the copy is a whole edition (days, stations with items and class limits, settings, invites) that the wizard's fields (length, class chips, station count) cannot express, so pre-filling would either show fields that are ignored or fork `createNextEdition`. One confirm form and one copy function keep both entry points identical. If that year already exists, the summary links to it; if the user is not owner/organiser of the newest edition (they organise an older year only), the summary asks them to contact its owner.

**"Skapa <Serie> <år+1>"** is shown on a closed edition's overview and as the main button on the series page (from the newest edition). Access: owner/organiser of the source edition (`requireNextEditionSource`); the source is only read, so an archived edition is a valid source. The confirm form (`/admin/<slug>/next-edition`) proposes the name, address and dates; the organiser can adjust every day's date and the registration window.

- **Dates:** every date moves by the same number of days: one year later on the same weekday, nearest the same calendar date (±3 days; `editionShiftDays`). Sat 15 May 2027 → Sat 13 May 2028. Multi-day editions keep their shape; registration dates shift by the same amount.
- **Copied:** days (name, prefix), classes with colours, stations (role, startable, class limits, paper code) with all items, score settings (style), registration settings (window, max, texts, follow settings, public results) with **registration closed**, and the invite structure: one new invite per station/start-finish desk that had one, and per station with an invite for its leads, **with new secrets**. New `patrol_code_key`.
- **The owning organisation** is that of the year it is made from. One outside Scoutnet has its present name there (04 §2.4). If a site admin has **stopped** it (04 §10.5), the form says so and asks for another from the person's own list. Without a choice nothing is created, and somebody with nothing to choose from is told that they can't create it. A series that exists keeps its own owning organisation, also a stopped one.
- **Never copied:** patrols, members, scores, devices, messages, contacts (station contacts, HQ phone). Branding is inherited from the series, not copied.
- A one-off competition gets a series created on the fly (its branding copied to the series). The series is new, so it gets the same owning organisation as next year's competition, and never a stopped one. This is the only way to make a series from a competition that exists.

## 4. "Ta bort personuppgifter"

> **Manual only in v0.1.** Automatic removal 90 days after closing is decided and must be built before `1.0.0` ([ADR-0011](../adr/0011-personal-data-removed-after-90-days.md)). This section describes what exists today.

Only on a **closed** edition, and only by its **owners** (organisers see who to ask, §1). Its overview shows a persistent reminder ("Personuppgifter finns kvar för N patruller – ta bort när resultaten är klara") until it is done; when no patrol has any left but there is other data, it says "Personuppgifter om funktionärer eller arrangörer finns kvar". The confirm page lists what goes and what stays; the owner types the edition's name. **The app cannot take its own backup first** (the app container has no `pg_dump`, and dumps are an infrastructure concern), so the page states that it cannot be undone.

**Backups are part of the deletion routine.** Removal does not touch the scheduled server backups; the data in them disappears only when those backups rotate out. The confirm page says so. Retention today:

| Backup | Retention | Where it is set |
|---|---|---|
| Local dumps on the server (`backup` service, every 15 min; pre-migrate dumps share the folder and the rotation) | newest **96** dumps ≈ **24 hours** | `compose.prod.yaml`: `BACKUP_INTERVAL` 900 s, `BACKUP_KEEP` 96 |
| Offsite copies (restic) | 14 daily + 8 weekly ≈ **8 weeks** | 04 §6.4 / §7.10: `restic forget --keep-daily 14 --keep-weekly 8` |

So removed personal data is gone from every copy **at most ~8 weeks** after "Ta bort personuppgifter". A restore from an older backup brings it back: after a restore, run the removal again for every edition with `anonymised_at` set in the live database before the restore. Changing `BACKUP_KEEP`, `BACKUP_INTERVAL` or the restic policy changes this promise; update this table, the confirm page text, the page Borttagna ("högst åtta veckor") and the privacy policy together.

**One list.** What is personal, and how each item is removed, is listed once, in `apps/web/src/lib/server/personalData.ts`. Four things are worked out from it: "is any left?" (`personalDataLeft`), removal, the site admin's overdue list (`personalDataOverdue`) and the export (`personalDataExport.ts`, `/admin/<slug>/personuppgifter.json`). A new personal column is added there and in the table below. `personalData.test.ts` fails while any column in the schema is missing from the list, also in tables that are kept whole. Everything removal clears counts as data left. Owners' memberships and the audit log do not. The export has everything that says something about a person, and the owners; it never has link tokens, their hashes, invite secrets or phones' keys.

Implementation: `anonymiseCompetition()` is the only entry point. It works in one transaction, which also writes an `audit_log` row (who, when, patrol count; ids only, 04 §10.3). It counts removed patrols and members separately. Running it again when nothing is left changes nothing and logs nothing; if new data has come, for example from a restored backup, it is removed and logged again. A site admin can run it on the owners' behalf from `/site-admin` (closed editions only, typed confirmation and a reason). Integration test: `apps/web/src/lib/server/anonymise.db.test.ts` ranks, removes, ranks again (deep-equal) and queries every affected table, and takes each item on its own through the check, the overdue list, the export and removal. After removal `anonymised_at` is set, and the entry for changes refuses every change to the competition (409), except the few that are meant for an archived one: [02 §19](02-backend-and-domain.md#19-changes-in-a-competition).

**Removed patrols and members** ([ADR-0016](../adr/0016-removed-patrols-are-kept-until-personal-data-removal.md)) are personal data until they are deleted:

- **With the rest:** "Ta bort personuppgifter" deletes removed patrols as rows, with their members, scores, reports, conflicts and history (`butDeletes` in the list). Patrols that are not removed are emptied, as in the table below. Their removed members are deleted with the others.
- **"Is any left?"** and the overdue list count every removed patrol, also one without contact, links or members.
- **The export** says for each patrol and member when, by whom and which way it was removed (`removed`, with nulls when it isn't).
- **One at a time:** an owner deletes a removed patrol or member permanently on the page Borttagna, also while the competition runs (`deletePatrolForever`, `deleteMemberForever` in `patrols.ts`). For a patrol, what phones sent about it is emptied in `command` too. For a member of a removed patrol, the patrol's contact details go as well if they are that person's, or if the contact is the patrol leader and nobody leads. The confirmation says which. A form that was open before the deletion can't bring the member back: the id is looked up in the audit log.

**Where a name can remain.** After "Ta bort personuppgifter":

- in backups, as above;
- on volunteers' phones, until the phone has contact again or its access ends, at most a week after the competition;
- in texts that organisers write themselves (`info_text`, `confirmation_text`, and the reason in the audit log), and in patrol names, if somebody put a person's name there;
- in the server's memory (patrol names in results and the prize ceremony), for minutes or until a restart;
- outside the app: exported and imported files, printouts, open pages and email.

After a permanent deletion of one patrol or member, also:

- a volunteer's own reports and comments, in the log on their phone;
- when only a member is deleted: volunteers' comments about the patrol, and the contact details of a patrol that is not removed, if they are that person's. The page says so, and that they are changed in the patrol's form;
- in messages to volunteers;
- where the person is stored a second time, in another patrol or under another spelling.

No list of deleted names is kept, so a new registration or an old import file can bring a name in again. `nothingLeft.db.test.ts` searches every column in the database, except images, after each kind of deletion.

### Every text/reference column that could identify a person

| Table.column | Decision |
|---|---|
| `member.*` (first/last name, troop_text, is_leader, removed_at / by / via) | **Deleted** (rows). With them goes who was patrol leader. |
| `patrol.contact_name / contact_phone / contact_email / contact_member_no` | **Nulled.** The export reads the name from the patrol leader when they are the contact. |
| `patrol.contact_is_leader` (the contact is the patrol leader) | Set to **false**. |
| `patrol.manage_token_hash / follow_token_hash / follow_token_enc` | **Nulled**; hashes moved to `retired_link` (hash → edition only). |
| `patrol.number / name / troop / track_id / status / paid / paid_at / start_station_id` | Kept (results, statistics), except for removed patrols, whose rows are **deleted**. Patrol names are team names, not personal names. |
| `patrol.removed_at / removed_by / removed_via` | Go with the removed patrol's row; empty on the others. |
| `retired_patrol_number` | Kept: competition and number only. |
| `device.display_name` (volunteer name), `is_lead`, the device grant | **Deleted** (rows; grants are only valid with the device row and its invite). |
| `invite.*` | **Deleted.** |
| `message.title / body / created_by`, `message_read` | **Deleted.** |
| `score.note`, `score.user_id`, `score.device_id` | **Nulled.** `points`, `style_points`, `raw`, `state`, `version`, `origin`, `decision`, `decided_by` (HQ or a station lead, not who), `scored_at` (visit time, 06 §2) kept. |
| `score_revision.reason / user_id / device_id / command_id` | **Nulled.** Points history kept. |
| `report.*` | **Deleted.** The score that counted is in `score`. |
| `conflict.resolved_by / resolved_by_device` | **Nulled.** |
| `score_conflict.existing / incoming` | Keys `deviceName, deviceId, userId, reason, note, by, name` **stripped**; `command_id` nulled. |
| `status_event.device_id / user_id` | **Nulled.** |
| `command.payload` → `{}`, `result_detail` → null, `device_id` → null | Ledger rows (id, type, result, sequence number, times) kept. |
| `competition_member` | **Deleted** except role `owner`. |
| `station.contact_name / contact_phone` | **Nulled.** |
| `competition.hq_phone` | **Nulled.** `registration_open` set false. |
| `asset.uploaded_by` | **Nulled.** Images kept (branding, not personal). |
| `competition.info_text / confirmation_text` | Kept: organiser texts. Registration stores no other free text (no comment field exists). |
| `change_log` (kind, entity id) | Kept: counts only, no personal data. |
| `app_user`, `session` | Not per edition (organisers' own accounts); untouched. |
| `competition.created_by`, `series.created_by` | Kept (the owner). |
| `series_member` | Kept: the series lives on with its owners and organisers. |
| `retired_link` | Kept: hash → edition only. |
| `organisation`, `organisation_representative` | Kept: they belong to no competition. Who represents an organisation outside Scoutnet, by member number, until that person is removed as representative. |
| `audit_log`, `site_admin_access`, `site_admin` | Kept: who operated the platform, and why. Ids and a reason that must not name participants (04 §10.3). |

## 5. Public archive

`/t/<series-slug>`: series branding; the current/upcoming edition (newest that is live) with registration and live-results links; "Tidigare år": every **closed** edition with `archive_public`, newest first, with year, date, place, number of patrols and the winners per class (patrol number, name, kår; only when that edition's results are public), each linking to `/r/<edition-slug>` (closed editions show "Slutresultat"). Organisers hide or show a year on `/admin/series/<slug>`. `/t/<edition-slug>` keeps working (edition slugs win) and links back to the series. Old patrol links of an archived edition redirect to `/arkiverad/<edition-slug>`.

**Points per station.** Removal keeps every score, so an archived year shows the same breakdown as on the day: tap a patrol on `/r/<slug>` for its points (and style) per station against the station's max. Public results show it **always once an edition is closed**; while it runs only when the organiser turns on "Visa poäng per kontroll under tävlingen" (`competition.station_results_live`, default off, so patrols cannot see a station's scores before they get there; copied to the next year). Organisers always see it on their results page, and the CSV export has one column per station. Rule: `showStationResults()` in `#lib/server/results.ts`; `publicTracks()` strips the breakdown otherwise.

### Older years from gokapp

`npm run gokapp:import -- --series <slug> --year <yyyy> --owner <memberNo>` adds an old gokapp year to a series as an already-archived edition (dry run first, `--commit` to write; 02 §9). It shows up under "Tidigare år" like any other closed year, with points per station and statistics.

## 6. Image storage

Uploaded images stay in **Postgres** (`asset.data`, owner decision): a few logos and covers per edition or series, ≤2 MB each, so backups and restores stay one database dump. All reads and writes go through `#lib/server/assetStore.ts` (`saveAsset` / `readAsset` / `deleteAsset`, plus `listAssets`, `copyAssets`), so a switch to object storage touches that one file. **Threshold:** move to an S3-compatible bucket only if uploads grow a lot, e.g. user or protocol photos (hundreds of MB per event), or if the dump size starts to slow backups/restores.
