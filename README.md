# scouttavling.se

Patrol competitions for scouts: registration, stations, scoring in the forest (offline), live HQ, results with points per station, statistics and the prize ceremony. A rebuild of [gokapp](https://github.com/erydberg/gokapp).

<p align="center">
  <img src="docs/media/poang-pa-kontroll.gif" width="300" alt="En funktionär knappar in patrull 108, sätter 12 + 4 poäng och sparar. Poängen sparas i telefonen och väntar på täckning.">
</p>

## Se det i aktion

Recorded at a calm pace, with captions explaining each step. All data is invented. They come from `apps/web/e2e/demo.e2e.ts`.

**Funktionären på kontrollen, även utan täckning.** Join via QR, score, undo, two patrols scored offline, then everything syncs.

https://github.com/user-attachments/assets/2e40cf91-ab10-459e-a3ca-e27b62998f0d

**Ledningscentralen live.** The volunteer saves a score and HQ sees it without reloading. HQ then corrects a score with a reason and sends a message that pops up on the phone.

https://github.com/user-attachments/assets/a2c7683a-e966-4c85-8ac7-046dacfbca13

**Mål med flera delar.** One scan, all parts on one screen: finish registration, nödbrev, händighet and orientering.

https://github.com/user-attachments/assets/0eba7865-9958-4d7c-a732-44559ae8ee7a

**Prisutdelning på storbild.** Places are revealed one at a time; tied patrols share a place.

https://github.com/user-attachments/assets/b4eab240-ab46-4f01-ad2e-9d9f8a7c9faf

**Tävlingens eget utseende.** Each competition gets its own logo, accent colour and cover image, with the organiser's logo and Scouterna as sender: settings, the public page, registration, the patrol pass, the follow page, live results and the printed scorecards.

https://github.com/user-attachments/assets/a90eeadc-7c25-4b93-9bdf-9043a9cea715

<!--
The videos are GitHub user-attachments (not stored in git). To refresh them after UI changes,
re-cut the clips and upload them as described in docs/media/README.md, then swap the URLs above.
-->

**Fler funktioner, med videor och bilder: [docs/FEATURES.md](docs/FEATURES.md).** Conflicts between reports, station leads, registration, import, printouts, statistics and more.

## About

scouttavling.se stands on **Erik Rydberg**'s work. His [gokapp](https://github.com/erydberg/gokapp), "a new version of the classic gokopen", is what this is a rebuild of. It worked out how a scout patrol competition is run in practice, and that shaped the design here:
- classes (tracks) with their own stations;
- stations scored in points and style points, with checkpoints that only record a visit;
- volunteers who only see their own station, and a start and finish desk;
- distributing patrols over start stations (both of gokapp's strategies are kept);
- public registration;
- the tie-break order of the results.

Old years from gokapp can be imported into the archive, ranked exactly as gokapp ranked them. Thank you, Erik. The home page says so too:

<p align="center">
  <img src="docs/media/startsida-dator.png" width="560" alt="Startsidan på en dator: Scouttävling, rubriken Från anmälan till prisutdelning — utan en enda manual, knappen Tävlingsledning och tacket: Scouttävling bygger vidare på gokapp av Erik Rydberg.">
  &nbsp;
  <img src="docs/media/startsida-mobil.png" width="200" alt="Samma startsida i en mobil, med tacket till Erik Rydberg och gokapp under knappen Tävlingsledning.">
</p>

- Architecture: [`docs/architecture/`](docs/architecture/README.md). Start with 01-overview.md §0 (as built).
- **Contributing:** [`CONTRIBUTING.md`](CONTRIBUTING.md): getting started, tests, conventions
- Stack: SvelteKit 3 + Svelte 5 (TypeScript 6), PostgreSQL 18, Drizzle, Node 24 LTS.

## Develop

```sh
npm install
docker compose -f compose.dev.yaml up -d      # PostgreSQL 18.6 on 127.0.0.1:5544
cd apps/web
cp .env.example .env
npm run db:reset                                 # migrate + demo data (GökOpen, GökHajk)
npm run dev                                   # http://localhost:5173 → /login → "Logga in som Bengt"
```

Checks, tests and conventions: [CONTRIBUTING.md](CONTRIBUTING.md). Schema changes: [docs/dev/MIGRATIONS.md](docs/dev/MIGRATIONS.md).

## Run with Docker

```sh
cp .env.example .env                                         # set GRANT_SIGNING_KEY:
npm run gen:grant-key -w apps/web
docker compose up -d --build                                 # http://localhost:3000
```

Production on a VPS (Traefik + Let's Encrypt, 15-minute DB dumps, restic offsite backups). New releases deploy themselves, Monday to Thursday only, through a timer on the server:

```sh
cp .env.example .env.prod                                    # DOMAIN, ACME_EMAIL, passwords, keys
scripts/auto-deploy.sh --now   # newest release: backup → migrate → replace app; on failure the previous one stays
```

Installing a server step by step: **[docs/dev/DEPLOY.md](docs/dev/DEPLOY.md)**. Schema changes, backups and rollback: **[docs/dev/MIGRATIONS.md](docs/dev/MIGRATIONS.md)**.

### Site admin (platform operator)

Granted and revoked only on the server's command line (never from the web). The person must have logged in once. Every grant/revoke is written to the audit log.

```sh
# dev (in apps/web)
npm run site-admin:grant  -- <memberNo> --reason "Driftansvarig för scouttavling.se"
npm run site-admin:revoke -- <memberNo> --reason "Slutar som driftansvarig"
npm run site-admin:list
# production: inside the running app container
docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml exec -e SITE_ADMIN_OPERATOR="$USER" \
  app npm run site-admin:grant -- <memberNo> --reason "…"
```

Site admins get `/site-admin` (search, owners, organisations outside Scoutnet, suspension, personal-data removal, temporary access, audit log). Details: [docs/architecture/04 §10](docs/architecture/04-security-and-operations.md).

### Old years from gokapp

Imports one gokapp database as an archived year of a series: patrol name, kår, class and points per station only. Dry run first; add `--commit` to write.

```sh
# the password stays out of the process list and shell history
read -rs GOKAPP_SOURCE && export GOKAPP_SOURCE   # mysql://user:pass@host:3306/gokapp
npm run gokapp:import -- --series hajk-dm --series-name "Hajk-DM" --year 2023 --owner <memberNo>
npm run gokapp:import -- --series hajk-dm --series-name "Hajk-DM" --year 2023 --owner <memberNo> --commit
```

Details and what is read: [docs/architecture/02 §9](docs/architecture/02-backend-and-domain.md).

**Domain and addresses.** Everything lives on one domain (`DOMAIN`), as paths: a competition or series is at `/t/<slug>`, with the short address `/<slug>` (for posters) redirecting there; results at `/r/<slug>`. Point DNS for both `DOMAIN` and `www.DOMAIN` at the server: `www` gets its own certificate and redirects permanently to `DOMAIN`. Other subdomains are not served. Addresses shown in the app follow `DOMAIN`. The released image has no domain built in, so the same image serves a test domain and production. Top-level routes are reserved and can never be used as a slug (`apps/web/src/lib/routing/slugs.ts`).

## Versions and releases

- **SemVer**: 0.x during development and pilot. `1.0.0` is the first real competition. After that, patch = fixes, minor = features, major = breaking changes (e.g. the offline sync format).
- **Conventional Commits** (`feat:`, `fix:`, `feat!:` …) drive the version. Work on short-lived branches and merge to `main` through pull requests. CI must pass.
- **release-please** keeps a release PR with the changelog up to date. Merging it tags `vX.Y.Z`, creates the GitHub Release and publishes `ghcr.io/benganellison/scouttavling:X.Y.Z` (also `X.Y` and `sha-…`, never `latest`) with build provenance.
- **Deploy**: the server pulls new releases itself, Monday to Thursday 08–20 (`scripts/auto-deploy.sh`, systemd timer), pinned to the image digest. Never automatically Friday to Sunday. Roll back with `scripts/auto-deploy.sh --version X.Y.Z`. Migrations run in the one-shot `migrate` container before the app starts ([docs/dev/DEPLOY.md](docs/dev/DEPLOY.md)).
