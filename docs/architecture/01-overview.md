# scouttavling.se — Architecture overview

Status: v0.1 as built, see §0 (proposal of 2026-10-15 below) · Sections: [02 Backend & domain](02-backend-and-domain.md) · [03 Client](03-client.md) · [04 Security & operations](04-security-and-operations.md)
UI design (all screens and user journeys): https://claude.ai/artifact/53qBCbWvJdNHSihkWFGqd6

**Origin.** scouttavling.se is a rebuild of [gokapp](https://github.com/erydberg/gokapp) by **Erik Rydberg**. Its domain model is gokapp's, extended to multiple days, several organisations and offline phones:
- classes with their own stations;
- stations with points and style points;
- checkpoints;
- volunteers tied to a station;
- start and finish;
- start-station distribution;
- registration;
- the tie-break order.

The ranking (02) and both distribution strategies follow gokapp's behaviour exactly, and the importer (02 §9) brings old gokapp years into the archive.

**Status: v0.1 as built (2026-10-28).** The sections below §0 are the original proposal (2026-10-15) and are kept for the reasoning behind each decision. **Where they differ from the code, §0 and the code win.** Sections 05 and 06 were written after the build and describe it as it is.

## 0. As built in v0.1

**Stack actually in use** (exact versions in `package.json`; everything is pinned):

| Layer | In use |
|---|---|
| Runtime | Node.js 24.22.1 (Debian trixie slim, pinned by digest), npm workspaces `apps/web` + `packages/domain`, TypeScript 6.0.3 |
| App | SvelteKit 3.1.0 + adapter-node 6, Svelte 5 (runes), Vite 8. Config lives in `apps/web/vite.config.ts` (Kit 3 has no `svelte.config.js`). |
| Data | PostgreSQL 18.6, Drizzle ORM 0.45.4 + postgres.js, migrations with drizzle-kit (`docs/dev/MIGRATIONS.md`) |
| Auth | openid-client (ScoutID BFF, Postgres sessions), jose (device grants and signed field commands) |
| Validation | Valibot, next to the code that uses it (`#lib/registration/rules.ts`, `#lib/field/protocol.ts`, …) |
| Client | Dexie (IndexedDB outbox and snapshot), barcode-detector (QR), a hand-written service worker (`src/service-worker.ts`) for the field app only |
| Other | qrcode (SVG), mysql2 (gokapp import CLI only) |
| Tests | Vitest + fast-check (unit, property and `*.db.test.ts` against a real Postgres), Playwright (e2e) |
| Quality | ESLint (incl. the module boundaries below), Prettier, `svelte-check`, `tsc -p apps/web/tsconfig.tools.json` |
| Hosting | **Not decided** ([ADR-0002](../adr/0002-portable-app-one-instance.md)); Scouterna's web services are the hope. Built and documented so far: one VPS with Docker Compose: Traefik v3.7.16 (TLS, www redirect, compression) behind a read-only docker-socket proxy, the app, Postgres, nightly local dumps and restic offsite backups (`compose.prod.yaml`, `scripts/deploy.sh`, 04 §7) |

**Proposed but not built** (each can still be added; none is needed for v0.1):

| Proposed | Instead |
|---|---|
| `packages/schema` (shared Valibot contract) | Schemas live in `apps/web` next to their use. The only code shared by browser and server outside `packages/domain` is `src/lib/field/protocol.ts` and `verify.ts`. |
| pg-boss queue, `POST /internal/jobs/tick`, scheduler | No background jobs. Expired sessions are purged on login; the retention reminder is the site admin's "Personuppgifter kvar" list. |
| Paraglide (i18n), Bits UI, TanStack Query | Swedish strings inline; own components (`src/lib/ui`); SvelteKit `load` + `invalidate` and SSE. |
| Workbox, `@vite-pwa` | Hand-written service worker, registered only from `/f` and `/j`. |
| SheetJS | Scoutnet's ".xls" is an HTML table and is parsed in the browser; real Excel workbooks are refused with "Spara som CSV". |
| Sentry/GlitchTip, pino | Errors go to the container log (04 §6.5). |
| rate-limiter-flexible | Own in-process limiter (`lib/server/rateLimit.ts`, `limits.ts`). |
| nodemailer, e-mail | No e-mail is sent: links are shown on screen. |
| S3 / object storage | Images in Postgres behind `lib/server/assetStore.ts` (05 §6). |
| Testcontainers, MSW, axe-core, dependency-cruiser | DB tests use the dev/CI database (`REQUIRE_DB=1` in CI); boundaries are ESLint `no-restricted-imports` rules in `eslint.config.js`. |
| Several app instances | **One instance.** Per-process state (results and competition caches, the SSE hub and its shared frames, rate limiters, sync concurrency counters, the media cache) would have to move to Postgres before a second instance is added. |

**Module boundaries (enforced by ESLint):** `packages/domain` is pure (no `node:*`, database or SvelteKit); `src/lib/**` never imports from `src/routes/**`; `src/lib/server/**` never imports UI modules; client code never imports `#lib/server/**`.

**Names that changed from the contracts in §4:** field sync is `POST /api/v1/field/<slug>/sync/commands` and `GET …/sync/snapshot` (C1, slug instead of id); the field app is `/f/<slug>` and the follow page `/folj/<token>` (C6); `/<slug>` is a short address for a competition or series (02 §1).

**CI** (`.github/workflows/ci.yml`, every PR): types (`svelte-check` and `tsconfig.tools.json`), ESLint, Prettier, unit tests, migration drift, the database tests, the UAT on a production build and the image build. `e2e-nightly.yml` runs the other e2e suites every night and on demand.

This document summarised the proposal and was **binding where the sections disagreed**. Section 4 lists every such case and the decision taken.

## 1. What we are building

scouttavling.se is a rebuild of gokapp. It covers the same job: patrols, stations, scores and results for scout patrol competitions. The rebuild is designed around the people using it in the forest:

- **Volunteers** join a station by scanning a QR code. They need no account and can work without coverage for hours.
- **Organisers** log in with ScoutID and are guided through setup. Competitions can be single-day or multi-day.
- **Start & finish desk and HQ** see live status, alarms and messages.
- **Paper fallback** is built in: reserve protocols and patrol scorecards, entered or photographed afterwards, with conflict detection against digital scores.
- **Participant import** reads Scoutnet exports, Excel or CSV, and sensitive data never leaves the browser.

## 2. System at a glance

```mermaid
flowchart LR
  subgraph Devices
    V[Volunteer phone<br/>PWA, offline-first]
    T[Start/finish tablet<br/>PWA, offline-first]
    A[Organiser / HQ<br/>browser]
    P[Public & parents<br/>browser]
  end
  subgraph EU host [EU host · deferred: serverless containers or VPS]
    SK[One SvelteKit 3.1 app · Node 24 LTS · one container<br/>SSR pages · API · BFF · sync · SSE · jobs]
    PG[(PostgreSQL 18<br/>data · sessions · ChangeLog · pg-boss queue)]
    OS[(Optional S3 bucket<br/>only if uploads grow, e.g. protocol photos)]
    SCH[Scheduler<br/>job tick]
  end
  KC[ScoutID<br/>Keycloak OIDC]
  V & T -- signed commands / SSE --> SK
  A & P --> SK
  SK -- "pooled SQL + one LISTEN per instance" --> PG
  SK -. presigned URLs, later .-> OS
  SCH -- "POST /internal/jobs/tick" --> SK
  SK -- OIDC code + PKCE --> KC
```

**Style:** one TypeScript codebase. One SvelteKit app is split into route groups (public, field, admin, HQ, ceremony, print), and the same app's server routes act as a modular monolith (02 §1). The pure `packages/domain` (ranking, distribution, sync rules, command signing) and `packages/schema` (Valibot) are shared by browser and server. The container is stateless: sessions, the job queue and the realtime change feed all live in Postgres. It can therefore scale to zero between events and run several instances on event days. SSE fan-out uses Postgres `LISTEN/NOTIFY` from day one. One instance carries about 500 patrols and 100 devices per competition, with several competitions live on the same weekend.

## 3. Key decisions

| Area | Decision | Main alternative rejected | Section |
|---|---|---|---|
| Stack | **TypeScript end-to-end**: SvelteKit 3.1.0 serves UI *and* API on Node.js 24.22.1 LTS, as one OCI container. This is the language the maintainer knows, with one codebase and a lean, scale-to-zero-friendly runtime. | Spring Boot/Java (maintainer doesn't know Java; two codebases); Rust/Axum (second language, slower feature work); Python; BaaS | 02 §1 |
| Shared code | `packages/domain` (pure TS) + `packages/schema` (Valibot 1.5.0) used by client and server. OpenAPI only if external integrations need it. | OpenAPI codegen between two languages | 02 §1, 03 §14 |
| Database | PostgreSQL 18.6 via **Drizzle ORM 0.45.4** + postgres.js 3.4.9, migrations with **drizzle-kit 0.31.11**. Pooled + direct URLs, so serverless and normal Postgres both work. | Kysely (good, but types and migrations by hand); MySQL (gokapp today) | 02 §1 |
| Domain | Competition → Day → Station → **ScoreItem**. A "kontrollgrupp" such as Mål is one station with several items. Item modes: RANGE, DISTINCT (labelled values), COUNT, CHECKIN, AUTO_ON_SCAN. Style points can be turned off per competition and per item. | Separate stations per finish item, as gokapp does | 02 §2 |
| Scores | Current `Score` plus append-only `ScoreRevision`, worked out from every volunteer's stored `Report`, no last-write-wins | — | 02 §4 |
| Client | One SvelteKit 3.1 / Svelte 5 app, offline field areas built on Dexie (IndexedDB) and a hand-written Workbox service worker | React 19 / Next 16 | 03 §1–2 |
| Realtime | Server-Sent Events from SvelteKit endpoints, with a per-competition ChangeLog cursor that resumes exactly. Fan-out via Postgres `LISTEN/NOTIFY` plus a polling backstop. Streams recycle at about 55 min. | WebSocket; in-process-only pub/sub | 02 §3, 03 §4 |
| Background work | **pg-boss 12.38.0** (Postgres queue) drained by instances and by a scheduled `POST /internal/jobs/tick`. Server PDF is optional and in a separate container. | graphile-worker (relies on LISTEN/session connections); always-on worker | 02 §8 |
| Auth (organisers) | ScoutID through a BFF in the **SvelteKit server**: `openid-client` 6.8.8 as a confidential client with PKCE, an httpOnly `__Host-sid` cookie, sessions in Postgres, CSRF double-submit. Users are keyed on `scoutnet_member_no`. | SPA public client | 04 §2 |
| Auth (field) | QR invite → device grant (ES256 via `jose` 6.2.12) bound to a WebCrypto key → every offline command signed | Plain bearer cookie | 04 §3 |
| Import | Parsed in the browser (SheetJS in a worker) against an allowlist of fields. Personnummer, addresses and criminal-record status are never uploaded, and the server rejects unknown fields. | Server-side parsing | 03 §8, 04 §6 |
| Printing | Browser HTML/CSS print for every A4 artifact, including "Save as PDF". A server PDF renderer is optional later. | All-server PDF (headless Chromium in the app image) | 03 §7, 02 §8 |
| Hosting | **Deferred** ([ADR-0002](../adr/0002-portable-app-one-instance.md): hopefully Scouterna's web services). Requirements: EU residency, OCI container, ≥60-min SSE requests, scale to zero with min-instances = 1 on event weekends. Options: Cloud Run (europe-north1) + Neon, Scaleway Serverless Containers + Serverless SQL, or a VPS (e.g. Hetzner) with Docker Compose + Traefik. | Committing to one host now | 04 §7 |
| Images | Event and series images (logos, covers) are stored **in Postgres** behind one module (`assetStore.ts`). Object storage only if uploads grow a lot (e.g. protocol or user photos). | An S3 bucket from day one | 05 §6 |
| Series | A **series** (GökOpen) owns branding and class colours; each year is a competition (edition). Public archive at `/t/<series>`. Personal data is removed manually per closed edition; results stay identical. | Copying competitions by hand each year | 05 |
| Migration | No personal data moves from gokapp. Old years are imported into the series archive (patrol name, kår, class, points) with `npm run gokapp:import`. Pilot runs in parallel with gokapp. | Big-bang switch | 04 §8, 02 §9 |

## 4. Cross-section contracts (binding)

The three sections were written in parallel and drifted on a few interfaces. Where a row predates the move to TypeScript, the decision has been updated. These are the decisions; each section should be read with this table in mind.

| # | Topic | Divergence | **Decision** |
|---|---|---|---|
| C1 | Sync endpoints | 02: `POST /competitions/{cid}/sync` · 03: `/api/v1/sync/commands` + `/snapshot` · 04: `/api/sync` | Push: `POST /api/v1/competitions/{cid}/sync/commands` (≤100 commands per batch, ordered by `deviceSeq`). Pull: `GET /api/v1/competitions/{cid}/sync/snapshot?since=<cursor>`. Each command gets one result: `accepted{version}` · `duplicate` · `conflict{server}` · `quarantined{reason}` · `rejected{reason}`. |
| C2 | IDs | 02/03: UUIDv7 · 04: ULID | **UUIDv7** everywhere (commands, entities, grants). |
| C3 | Field-device auth | 03: device-scoped cookie · 04: ES256 device grant + signed commands | **04's model.** The grant (ES256 JWS, `typ st-grant+jwt`) and a non-extractable P-256 key live in IndexedDB. Each command is a JWS (`typ st-cmd+jwt`) whose body is 02's envelope (`commandId, deviceId, deviceSeq, baseVersion, type, payload, clientNow`) plus a `prev` hash. Unsent scores survive grant expiry or revocation. |
| C4 | Revoked/late commands | 02 asks | **Quarantine for HQ review, never drop.** These are resolved in the same conflict UI that paper entry uses. |
| C5 | Where the BFF runs | 03 asks | **The SvelteKit server owns** `/auth/login`, `/auth/callback`, `/auth/logout` (openid-client), the Postgres-backed session and CSRF (`X-XSRF-TOKEN`). UI, `/api/*` and `/auth/*` are one app on one origin, so there is no proxy routing. SSR `load` functions call server modules directly. `GET /api/v1/me` returns `{memberNo, name, groups[{groupNo, name}], roles[{competitionId, role, stationIds?}]}`. Any logged-in ScoutID user may create a competition; `groups` lists the organisations they can pick as owner. |
| C6 | Patrol QR payload | 02: `ST1:<comp>:<nr>:<check>` · 03: `https://scouttavling.se/p/{patrolCode}` | Combine both: **`https://scouttavling.se/p/ST1.<comp>.<nr>.<check>`** (`check` = 4-character HMAC). The in-app scanner parses and verifies it offline. A normal phone camera opens a neutral landing page showing the patrol name and "open in the scoring app", **not** the follow page. The follow page stays behind its own secret link `/f/<128-bit>`, so a photo of a patrol pass doesn't expose it. |
| C7 | Schema migrations | Flyway (Java stack) replaced | **drizzle-kit 0.31.11**: generated SQL files reviewed in PRs, plus hand-written SQL where needed. They run as a one-shot job on the direct DB URL before each rollout, never on app start, and are expand/contract so the previous revision and N-1 clients keep working. |
| C8 | Undo | — | 10 s undo window in the UI, with the outbox flushed about 3 s after the last change. Once sent, undo becomes a compensating `VoidScore` command. |
| C9 | Error reporting | 03 asks | **Sentry protocol** via `@sentry/sveltekit` 11.8.0 on client (with offline buffering) and server. The backend is GlitchTip 6.1.8 (self-hosted on a VPS, or hosted) or Sentry SaaS EU, chosen with hosting (04 §7). |
| C10 | "I mål" status | 02 asks | The Mål station's **AUTO_ON_SCAN** item sets the patrol to *I mål*. The C1 desk can override it. |
| C11 | Birth data | 02/04 allowed an optional birth year | **None stored.** Stripped in the browser; the import field allowlist has no birth field. |
| C12 | Shared domain code | New with the TS stack | `packages/domain` is the **single implementation** of ranking + tiebreak, distribution, item/score validation, sync `decide()` rules, the command envelope + JWS signing/verification, the QR parser and import normalisation. It is pure TS with no I/O (enforced by dependency-cruiser). The server result is authoritative, and the client uses the same code for previews and offline checks. `packages/schema` (Valibot) is the API contract. |

## 5. Version baseline

Every version below was verified against the npm registry, nodejs.org, postgresql.org and official release pages on **2026-10-15**, following the brief to use the latest stable versions. Re-check at the start of each phase.

| Layer | Pinned versions |
|---|---|
| Runtime | Node.js 24.22.1 LTS (`node:24.22.1-trixie-slim`), npm workspaces, TypeScript 6.0.3 |
| Server | SvelteKit 3.1.0 + `@sveltejs/adapter-node` 6.0.0, openid-client 6.8.8, jose 6.2.12, pg-boss 12.38.0, rate-limiter-flexible 11.2.2, `@aws-sdk/client-s3` 3.1152.0, nodemailer 10.1.1, pino 10.4.0, uuid 14.0.3 |
| Data | PostgreSQL 18.6, Drizzle ORM 0.45.4, drizzle-kit 0.31.11, postgres.js 3.4.9, restic 0.19.1 (offsite dumps / VPS) |
| Shared | Valibot 1.5.0 (`@valibot/to-json-schema` 1.8.0 only if OpenAPI is needed) |
| Client | Svelte 5.57.2, Vite 8.3.4, Dexie 4.4.6, Workbox 7.4.1, TanStack Svelte Query 6.3.3, Bits UI 2.19.5, Paraglide JS 2.29.0 |
| Field features | barcode-detector 3.2.2 / zxing-wasm 3.1.5, SheetJS 0.20.3 (from cdn.sheetjs.com, **not** npm `xlsx`) |
| Testing | Vitest 5.0.5, fast-check 4.10.2 + `@fast-check/vitest` 0.5.0, `@testcontainers/postgresql` 12.2.1, Playwright 1.64.1, axe-core 4.14.0, MSW 3.0.3, dependency-cruiser 18.6.0 |
| Tools | mysql2 3.24.6 (gokapp import) |
| CI | actions/checkout v7.0.1, actions/setup-node v7.1.0, docker/setup-buildx-action v4.4.1, docker/metadata-action v6.2.0, docker/build-push-action v7.4.0, docker/login-action v4.6.0, trivy-action v0.36.0, attest-build-provenance v4.2.2 |
| Ops (by option) | Traefik v3.7.16 (VPS only), Uptime Kuma 2.5.6, GlitchTip 6.1.8, Prometheus 3.15.0 / Grafana 13.2.4 (VPS, optional), Keycloak 26.8.1 (local dev only) + scoutid-keycloak-provider v0.14.0 |

**Known freshness risks and pairing constraints:**

- **SvelteKit 3 ↔ TypeScript 7:** Kit 3.1.0 peers on `typescript ^6.0.0`, so TS 7.0.2 (native compiler) cannot be used anywhere in the monorepo yet. Move all packages together when the peer range widens.
- **SvelteKit 3:** released 2026-10-01. The fallback is SvelteKit 2.70.3 (with adapter-node 5.5.7), using the same architecture.
- **`@vite-pwa/sveltekit`:** doesn't support SvelteKit 3 yet, hence the hand-written Workbox service worker.
- **Drizzle 1.0:** in RC (`1.0.0-rc.4`) while 0.45.x is "latest". Plan one upgrade during the build, and keep queries in per-module repo files.
- **Node 26:** "Current" (26.12.0), and becomes LTS at the end of October 2026. Switch the base image at the first 26.x LTS.
- **pg-boss** brings its own `pg` driver next to postgres.js. That is accepted, since only pg-boss uses it.

## 6. Open questions

**Answered by the organisers (2026-10-15):**
- **Exact ties share the place** (1, 2, 2, 4); no further tiebreak.
- **Birth year is not needed.** No birth data is stored; the import strips birth years in the browser, including inside free-text member lists.
- **Operator / GDPR processor:** normally the **scout district**; Scouterna or an association are also acceptable. The [owning organisation](../../GLOSSARY.md#people-and-roles) remains controller.
- **Who may create competitions:** **any logged-in ScoutID user.** No role-key check; the owning organisation is picked from their memberships and the organisations they represent (04 §2.4).
- **ScoutID production:** live since autumn 2026 at `https://id.scouterna.se/realms/scoutid` (wiki checked 2026-11-02). Build against dev (`https://dev1.id.scouterna.se/realms/scoutid`); request both clients in one email: dev comes first, prod once ScoutID has verified the client type (draft email in 04 §2.7).
- **Backend language (product owner, 2026-10-15):** TypeScript end-to-end, one codebase.

**For the team:**
1. **Hosting (deferred).** The hope is Scouterna's own web services ([ADR-0002](../adr/0002-portable-app-one-instance.md)). The original question: choose between serverless containers (Cloud Run + Neon, or Scaleway Serverless Containers + Serverless SQL) and a VPS, after the phase-0 spike measures cold starts and SSE behaviour (04 §7). Does the district, as processor, require an **EU-owned** provider? That would rule out Cloud Run/Neon.
2. Whether to add Postgres row-level security on top of the app-level scoping to each competition (02 §2, 04 §4).
3. Confirm the prices that could not be verified: Scaleway Serverless SQL, Hetzner after its 2026 repricing, and 46elks. The docs give ranges.

## 7. Suggested build order

0. **Spike (2–3 weeks), on a serverless container *and* a VPS with the same image:**
   - ScoutID dev login through the SvelteKit server with `openid-client` (PKCE, Postgres session, CSRF).
   - SSE through the platform front end: 60-min limit, 55-min recycle and resume, and `LISTEN/NOTIFY` fan-out across two instances on a pooled/direct serverless Postgres.
   - A signed offline command round-trip (WebCrypto key → `jose` verification → `decide()`) on a cheap Android phone in flight mode.
   - Cold-start time with min-instances 0 vs 1, and the drizzle-kit migrate job.
   - Exit: hosting decision (04 §8, phase 0).
1. **MVP for the pilot:**
   - Organiser setup (single- and multi-day, stations with items).
   - Patrol import plus self-registration.
   - QR invites and volunteer scoring with offline sync.
   - Start & finish desk, including the combined finish (samlad målgång).
   - Reserve protocol and scorecard printing.
   - Results.
2. **Pilot competition:** run in parallel with gokapp, which stays the system of record. Compare rankings with the migration checker (02 §9).
3. **Day-of features:** HQ dashboard with alarms, messages with read receipts, paper entry/photo with conflict review, follow-my-patrol, prize ceremony.
4. **Default for new competitions, then decommission gokapp.** Keep a static results archive and wipe gokapp's database (04 §8).

## 8. Housekeeping

The repo root contains a real Scoutnet export (`Hajk-DM 2022 … .xls`) with personnummer and addresses. It has never been committed. `.gitignore` now excludes `*.xls`, `*.xlsx`, `*.csv`, `*.ods` and `.env*`. Still to do: add a secrets/personnummer scan to CI (04 §6.5).
