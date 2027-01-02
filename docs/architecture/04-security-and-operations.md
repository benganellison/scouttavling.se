# 04 – Identity, Security, Privacy and Operations

> **Status:** written as the proposal (2026-10-15) and updated where noted ("As built", review sections). Where it differs from the code, [01 §0 As built](01-overview.md#0-as-built-in-v01) and the code win.

Status: proposal · Scope: identity & access (ScoutID), authorisation, threat model, GDPR, hosting, deployment, operations, migration from gokapp.
Versions verified against official release channels on 2026-10-15.

This section defines **contracts** that the backend/domain (02) and client (03) sections must implement: the session model, token formats, roles and permissions. Everything else here is an operational recommendation.

---

## 1. Summary of decisions

| # | Decision |
|---|----------|
| D1 | ScoutID login through a **Backend-for-Frontend (BFF)** in the SvelteKit server: it is a *confidential* OIDC client (client secret + PKCE S256) using the OpenID-certified `openid-client` 6.8.8. The browser only holds an httpOnly `__Host-` session cookie and never sees ScoutID tokens. |
| D2 | Users are keyed by **`scoutnet_member_no`**. `sub` is stored as a secondary attribute only. We do **not** ask for the "member number as `sub`" mapper. |
| D3 | **Any logged-in ScoutID user may create a competition** (organiser decision 2026-10-15; no role-key check). The owning organisation is picked from the user's `scoutnet-memberships` and the organisations outside Scoutnet that they represent. Per-competition rights live in our own database. |
| D4 | Non-account actors (station volunteers, start/finish tablets) get a **device-bound grant**. A QR invite secret is exchanged once, online, for an ES256-signed JWS bound to a non-extractable WebCrypto key on the device. Every offline score command is signed with that device key and verified on sync. |
| D5 | Revocation is done through an **invite generation counter** and **per-device revocation**. Commands that arrive after a revocation are **quarantined for HQ review** rather than dropped, which matches the paper-protocol fallback. |
| D6 | Scoutnet exports are **parsed in the browser** with a column allowlist. Personnummer, addresses and criminal-record status never leave the device. |
| D7 | Hosting is **deferred**; the hope is Scouterna's own web services, and the app runs as one instance ([ADR-0002](../adr/0002-portable-app-one-instance.md)). The app is one OCI container plus Postgres 18 (uploaded images are stored in Postgres; an S3 bucket is added only if uploads grow a lot, e.g. protocol photos, 05 §6), and §7 fixes the requirements (EU residency, ≥60-min SSE requests, scale to zero with min-instances on event days). The preferred options are serverless containers (Cloud Run, Scaleway); a VPS with Docker Compose + Traefik is the fallback. Roughly €2–16/month between events plus €2–12 per event weekend serverless, or €13–38/month flat on a VPS. |
| D8 | The [owning organisation](../../GLOSSARY.md#people-and-roles) of a competition is the **controller**. The operator of scouttavling.se is the **processor** under a DPA; organisers confirmed (2026-10-15) this will **normally be the district** (Scouterna or an association also acceptable). Personal data is deleted **90 days after a competition closes**, and protocol photos **30 days** after results are final. |

---

## 2. ScoutID integration

### 2.1 Facts from the ScoutID documentation (wiki checked 2026-11-02)

- Keycloak realm `scoutid`. Issuers (the `SCOUTID_ISSUER` value; discovery is `<issuer>/.well-known/openid-configuration`):
  - dev: `https://dev1.id.scouterna.se/realms/scoutid`
  - prod: `https://id.scouterna.se/realms/scoutid`, **live**.

  The old dev realm `https://dev.id.scouterna.se/realms/scoutnet` (still shown on a few wiki pages, e.g. Joomla and Photoprism) returned HTTP 403 on 2026-11-03; do not use it.
- Registration: the wiki asks for service name, contact person, protocol, redirect URIs, scopes and a short description. Prod clients are set up once the client type is verified, so expect the dev client first and prod after.
- Authorization code flow. Public clients must use PKCE S256. Confidential clients get an id and secret. Access-token lifetime is set per client at registration. ScoutID SSO sessions last 30 days.
- Scopes: `openid` (sub, preferred_username `<member_no>@scoutnet`), `profile` (name, given/family name, picture, birthdate, locale, `scoutnet_member_no`), `email` (`email`, `email_verified` which is always true, plus optional `alt_email`/`scouterna_email`), `phone` (`phone_number`, E.164; **we do not request it**), `scoutnet-memberships` (must be requested explicitly: `primary_group_name`, `primary_group_no`, `group_emails_json`, `memberships`).
- `memberships` is keyed by `groups`, `troops`, `patrols`, `organisations`, `regions`, `districts`, `corps`, `networks`, `projects`. Each entry has `roles[]` of `{id, key, name?}`. **No complete list of role keys is published.** The examples are `it_manager` at kår level, `leader`/`vice_leader` at troop level and `board_member` at organisation level.
- Membership data reflects Scoutnet *at login time*.
- `sub` is a Keycloak UUID that is opaque and not guaranteed to survive future migrations. The wiki names the member number as "the stable identifier". The `preferred_username` format changed before provider v0.14.0 (current: provider v1.0.1, 2026-10-23, with no claim changes since v0.14.0; the ScoutID image `scoutid-keycloak` 1.1.0 is Keycloak 26.8.1 + provider 1.0.1), so prefer the dedicated `scoutnet_member_no` claim over parsing it.

### 2.2 Flow choice: BFF confidential client (recommended) vs SPA public client

| | BFF / confidential client (**recommended**) | SPA public client |
|---|---|---|
| Token storage | Server-side session. Browser gets an httpOnly, Secure, SameSite=Lax `__Host-sid` cookie. | Tokens in JS memory or storage, so XSS can steal them. |
| Client secret | Yes, plus PKCE. Defence in depth. | None. |
| Membership claims | Read once at login and turned into our own roles. Large `memberships` JSON never reaches the browser. | The SPA must parse claims or call the API with a bearer token. |
| Offline | Not relevant: the organiser UI needs the network for admin anyway. Offline scoring uses device grants (§3), not ScoutID tokens. | Offline refresh-token handling in the browser is fragile. |
| Libraries | **`openid-client` 6.8.8** (panva, OpenID-certified RP) in SvelteKit server routes; **`jose` 6.2.12** for sealed cookies and grants. | `oidc-client-ts` 3.5.0 or similar. |

**Decision:** use the BFF pattern in the SvelteKit server (01 C5). `GET /auth/login?returnTo=` uses `openid-client` (`discovery()` against the issuer URL, client auth `client_secret_basic`). It creates `state`, `nonce` and a PKCE S256 verifier and stores them, with `returnTo`, in a short-lived (10 min) `__Host-oidc` cookie, encrypted with `jose` (`dir`/A256GCM). Then it redirects to ScoutID. `GET /auth/callback` runs `authorizationCodeGrant()`, which checks state, PKCE and the ID token (issuer, audience, nonce, signature via JWKS). After that the server:

1. Reads the claims, upserts `app_user`, and snapshots the memberships used for the owning-organisation picker (§2.4).
2. **Discards ScoutID access and refresh tokens.** We call no ScoutID API after login, so storing them only adds risk. If a later feature needs userinfo refresh, keep the refresh token encrypted server-side.
3. Issues our own session. The id is 256 random bits, and only its SHA-256 is stored in a Postgres `session` table, so it works across instances and survives scale-to-zero. Sessions have a 12 h idle and 7 day absolute timeout, and the id is rotated at login. The cookie is `__Host-sid; Path=/; Secure; HttpOnly; SameSite=Lax`.
4. **CSRF:** SvelteKit's built-in Origin check covers form actions. For JSON, `hooks.server.ts` requires a double-submit `XSRF-TOKEN` cookie echoed in `X-XSRF-TOKEN` on every unsafe `/api` method that is authenticated by the session cookie. Device endpoints (`/join`, `/sync/*`) use no cookies and are authenticated by signatures (§3).

> **As built (v0.1):** simpler than the above. `GET /auth/login?next=` keeps the PKCE verifier, `state` and `next` in three short-lived (10 min) httpOnly, SameSite=Lax cookies on `Path=/auth` (`oidc_v`, `oidc_s`, `oidc_n`), not encrypted, and sends no `nonce` (PKCE and `state` protect the code flow). The client secret goes as `client_secret_post` (openid-client's default; ScoutID supports both). Sessions last 7 days absolute, with no idle timeout. The rest (tokens discarded, hashed session id in Postgres, `__Host-sid`, CSRF) is as described.

The SPA gets the current user from `GET /api/v1/me` and starts login with a top-level navigation to `/auth/login?returnTo=<relative path>`. `returnTo` must be a same-origin relative path, validated against open redirects.

### 2.3 Scopes and claim mapping

Request: `openid profile email scoutnet-memberships` (`SCOPES` in `apps/web/src/lib/server/scoutid.ts`). No `phone`: nothing uses it.

| Claim | App field | Notes |
|---|---|---|
| `scoutnet_member_no` | `app_user.member_no` (unique, **primary natural key**) | Reject a login that has no member number. Microsoft-only accounts are not supported in v1. |
| `sub` | **not stored** | Never used as a key: the wiki does not guarantee it over time. |
| `name`, `given_name`, `family_name` | display name | Refreshed at each login. |
| `email` | `app_user.email` | May be a group address. Use it only for notifications the user turned on. |
| `phone_number` | not requested | `app_user.phone` exists for a possible later opt-in ("use my phone number for SMS during the event") and stays empty in v1 (or is dropped, 02 tech debt). |
| `birthdate`, `picture`, `locale` | **not stored** | Data minimisation. `locale` may set UI language for the session only. |
| `memberships.groups` | `app_user.groups` (`[{groupNo, name}]`, primary group first), replaced at each login | The "which kår" picker (§2.4). Role keys are not stored: nothing checks them. |
| `troops`, `patrols`, other types | not stored in v1 | |

**Linking imported people.** When a patrol leader or contact person is imported with a member number (§6.4), the backend stores it on `person.member_no`. If a ScoutID user with that number logs in later, the backend links them automatically and they see "your patrols". It never gives them more than the patrol-leader role for those patrols.

### 2.4 Authorising competition creation

**Decision (organisers, 2026-10-15): any logged-in ScoutID user may create a competition.** There is no role-key allowlist.

- When creating, the user picks the **owning organisation**: a kår or district from their `memberships` (pre-selected: `primary_group_no`), or an organisation outside Scoutnet that they represent (§10.2). That organisation is the GDPR controller (§6); the creator becomes `owner`.
- **Stored** on the competition and the series as `owner_group_kind`, `owner_group_no` and `owner_group_name`. Kind and number together identify it. The kinds are `kar`, with the number from Scoutnet, and `organisation`, with `organisation.id`. A version before migration `0007` leaves a kind that is missing or wrong, and the number then tells which it is ([MIGRATIONS §11](../dev/MIGRATIONS.md#11-rolling-back-in-production)).
- **One module**, `lib/server/owningOrganisation.ts`, decides what a person can choose, for a new competition (and its series) and in settings. A form sends kind and number together, and the choice is checked in the transaction that saves it. In settings the present one can always be kept, and an organisation outside Scoutnet then keeps the name it was saved with. Next year's competition, a series made from a competition and an imported year inherit theirs, whoever makes them, except next year's from a stopped one (§10.5). An organisation outside Scoutnet then has its present name, also when the year it is copied from was closed and kept an old one.
- **Only the competition's owners change it**, in settings (`changeOwningOrganisation.ts`). Everybody else who can save there, also a site admin with temporary access, sees which it is and whom to ask, and is refused if the form sends another one. Without a choice in the form it stays as it is, also when there is none. The exception is a competition that has none: an owner who can choose one must. A site admin can change it on the owners' behalf, with a reason, from `/site-admin/c/<slug>`, to what at least one owner who isn't suspended can choose. The role (the owner's, or the site admin's), the choice and the saving are checked under the competition's lock (02 §19): the organisation's row is taken, and then the owners' accounts `FOR SHARE`, so that a suspension is either seen or waits. The change is logged (§10.3).
- **An old page changes nothing by itself:** settings also send the organisation that the page was loaded with. If the choice is still that one, the owning organisation is left alone, whatever another owner has changed it to since.
- **Kårer are those from the latest login, and representatives are read each time.** The login updates only that list: roles in competitions are explicit grants in our database and stay until an owner removes them, so a running event doesn't break because Scoutnet changed mid-weekend. Somebody added before their first login can choose the organisation at once, and somebody removed can't any more, without logging out. The organisation's row is locked while the choice is saved; the lock order is in the module. Representing an organisation gives no access to its competitions, and a role in a competition makes nobody a representative.
- Abuse guards instead of role checks: at most 5 new competitions per user per day, new competitions are unlisted until the owner publishes the competition page, and a site admin (platform operator) can suspend a competition or user (audited, §10).
- Inviting co-organisers by member number creates a pending `competition_role` row keyed on `member_no`. It becomes active the first time that member logs in. An email is sent only if the inviter supplies an address. **We never look people up in Scoutnet.**

### 2.5 Logout

**As built:** `POST /auth/logout` ends only our session (the row is deleted and the cookie cleared) and redirects to `/`. The ScoutID SSO session stays, so the next login may go straight through without a password. We keep no ID token, and need no post-logout redirect URI. Single logout (redirect to the `end_session_endpoint` with `id_token_hint`) can be added later if organisers on shared computers need it. Shared start/finish tablets never hold a ScoutID session (§3.6), so a logout there cannot sign a parent out of ScoutID. Back-channel logout is not required for v1.

### 2.6 Environments

| Env | ScoutID | Redirect URI |
|---|---|---|
| local | dev (`dev1.id.scouterna.se`), or local Keycloak **26.8.0** + `scoutid-keycloak-provider` **v1.0.1** via the provider repo's Docker Compose (ScoutID itself runs image `scoutid-keycloak` 1.1.0 = Keycloak 26.8.1) | `http://localhost:5173/auth/callback` |
| test server | dev (`dev1.id.scouterna.se`) | `https://scouttavling.thengt.se/auth/callback` |
| prod | `id.scouterna.se` | `https://scouttavling.se/auth/callback` |

Each environment has its own client id and secret, stored only in that environment's secret store (§7.7). The issuer URL is configuration, not code. The test server (`docs/dev/DEPLOY.md`) uses the dev client until it moves to scouttavling.se and the prod client.

### 2.7 Client registration email (draft, Swedish)

> **Till:** scoutid@scouterna.se
> **Ämne:** Klientregistrering ScoutID (OIDC) – scouttavling.se
>
> Hej!
>
> Vi bygger **scouttavling.se**, en ideellt driven webbtjänst för att arrangera patrulltävlingar (t.ex. hajker och DM). Den ersätter dagens gokapp. Tävlingsledning och funktionärer i kåren loggar in med ScoutID för att skapa tävlingar, bjuda in medarrangörer och hantera kontroller och resultat. Patrulledare kan även logga in för att se sina patruller.
>
> - **Tjänstens namn:** scouttavling.se
> - **Kontaktperson:** <namn>, <e-post>, <telefon>
> - **Protokoll:** OpenID Connect, authorization code flow med PKCE (S256), **konfidentiell klient** (backend-for-frontend; tokens lämnar aldrig servern)
> - **Redirect URI:er:**
>   - dev (realmen `scoutid` på dev1.id.scouterna.se): `http://localhost:5173/auth/callback`, `https://scouttavling.thengt.se/auth/callback`
>   - prod: `https://scouttavling.se/auth/callback`
> - **Post-logout redirect URI:er:** behövs inte (utloggning sker bara hos oss)
> - **Scopes:** `openid profile email scoutnet-memberships`
> - **Access token-livslängd:** standard räcker (vi använder bara ID-token vid inloggning och skapar en egen session)
> - **Sub-mapper:** behövs inte, vi använder `scoutnet_member_no` som nyckel.
>
> Vi skulle gärna få en klient i **dev** nu och en i **prod** när ni har verifierat klienttypen. Testservern på scouttavling.thengt.se använder dev-klienten tills vi flyttar till scouttavling.se.
>
> Vi lagrar endast medlemsnummer, namn, e-post och kårtillhörighet. Födelsedatum och profilbild sparas inte. Personuppgiftsbiträdesavtal tecknas med arrangerande kår.
>
> Tack!
> <namn>, för scouttavling.se

---

## 3. Device grants: volunteers, stations and start/finish tablets

### 3.1 Requirements

Volunteers often have no account, and many are parents. A single scan of a QR code should let several of them join one station or a station group. They must be able to work offline for a multi-day event. HQ must be able to revoke access ("make a new code, the old one stops working"), and every score must remain attributable and verifiable when it syncs hours later.

### 3.2 Objects and formats (contract)

**(a) Invite (QR)**: an opaque bearer secret stored server-side as a hash.

```
https://scouttavling.se/j/<inviteSecret>
inviteSecret = base64url(16 random bytes)  // 128 bits, rendered as a QR code
```

| DB `invite` row | |
|---|---|
| `secret_hash` | SHA-256(secret). The plaintext is shown only when the QR is generated. |
| `competition_id`, `role` (`station_volunteer` \| `startfinish` \| `hq_viewer`), `station_ids[]` | Scope. |
| `generation` | Increments on "Create new code". Older invites are marked `revoked`. |
| `valid_from`, `valid_until` | Default: from 7 days before the event to event end + 12 h. |
| `max_devices` (default 10), `require_approval` (default off) | Limit the damage if a QR leaks. |

**(b) Device grant**: a JWS (compact, **ES256**) issued by the backend in exchange for an invite. The device must be online for the exchange.

```json
// header
{ "alg": "ES256", "typ": "st-grant+jwt", "kid": "grant-2026-10" }
// payload
{
  "iss": "https://scouttavling.se",
  "jti": "0192…",                   // grant id (UUIDv7, 01 C2)
  "sub": "0192…",                   // device id
  "cid": "0192…",                   // competition id
  "role": "station_volunteer",
  "stations": ["0192…", "0192…"],
  "gen": 3,                          // invite generation at issuance
  "name": "Anna (förälder)",         // self-chosen display name, optional
  "mno": null,                       // member_no if the volunteer attached ScoutID
  "iat": 1760000000,
  "nbf": 1760000000,
  "exp": 1760300000,                 // event end + 24 h (multi-day aware)
  "cnf": { "jkt": "<RFC 7638 thumbprint of the device public key>" }
}
```

- Device key: during the join, the client calls `crypto.subtle.generateKey({name:"ECDSA", namedCurve:"P-256"}, /*extractable*/ false, ["sign"])` and stores the `CryptoKey` in IndexedDB. The join request carries the public JWK and a proof of possession, which is a signature over the server-provided `nonce`.
- The server signing key is ES256 and lives in the secret store. Rotate it yearly (new `kid`). Old public keys are kept until every grant signed with them has expired. The server uses **`jose` 6.2.12** (`SignJWT`, `jwtVerify`, `compactVerify`, `calculateJwkThumbprint`). The client signs with native WebCrypto, and the shared envelope code lives in `packages/domain/command`.
- The grant goes to the client as JSON (`{grant, publicKeys}`) and is stored in IndexedDB, **not** in a cookie, because it must work offline and in installed PWAs. It is useless without the non-exportable private key.

**(c) Signed command**: each score or check-in recorded offline is wrapped in a JWS signed by the **device key**.

```json
// header
{ "alg": "ES256", "typ": "st-cmd+jwt", "jwk": null, "kid": "<grant jti>" }
// payload
{
  "cmd": "RecordScore",              // command type from 02 §4
  "id": "0192…",                     // client-generated UUIDv7: idempotency key
  "seq": 42,                          // per-device monotonic counter
  "prev": "<base64url SHA-256 of the previous command JWS>", // hash chain
  "at": "2026-10-17T10:41:07.120+02:00", // device clock
  "cid": "0192…", "station": "0192…",
  "body": { "patrolId": "...", "points": 12, "...": "..." }
}
```

The sync endpoint `POST /api/v1/competitions/{cid}/sync/commands` (01 C1) takes `{commands:[jws...]}` (batch, ordered by `seq`). The device sends the grant as `Authorization: Grant <jws>`, but the grant alone is not enough because every command must also be signed by the bound key.

**(d) A station lead's request** (as built): a decision or correction goes to `POST /api/v1/field/{slug}/lead` as a JWS signed by the same device key, but with its own `typ` (`st-lead+jwt`) and shape. Neither address accepts the other's kind, so a decision can never be queued and sent as a report. The phone must be connected, not expired or replaced, a lead **now** (`device.is_lead`, never a claim in the grant) and at the station in question, both in its grant and in its row. This is checked in the same transaction as the write. The request has an id: sent again, it gets the same answer and is not carried out twice, and the same id with other content is refused. A phone has one request at a time (503 for more). A refused request leaves nothing behind.

### 3.3 Server verification on sync

For each command, in order:

1. The grant signature is valid with a known `kid`, `iss` and `cid` match, and `exp` has not passed **at the command's `at` time** (see skew below).
2. The command signature verifies against the device public key registered under `grant.sub`, and its thumbprint equals `cnf.jkt`.
3. `body.station ∈ grant.stations`, and `cmd` is allowed for `grant.role` (§4).
4. **Replay:** `id` must be unique, so a duplicate returns the original result idempotently. `seq` must be greater than the last accepted `seq` for that device, and `prev` must match. A gap is accepted but flagged, since a lost command is a signal worth seeing.
5. **Clock skew:** accept if `at` lies within [event start − 1 h, min(server_now, event end + 24 h)] and is no more than 10 min ahead of server receive time. Outside that window, the command is quarantined, not rejected. The server records `received_at` alongside `at`, and ordering uses `seq` per device, never wall-clock time across devices.
6. **Revocation:** the command is quarantined if the device is revoked, or if `grant.gen < invite.current_generation` and the grant was not explicitly re-issued.

**Quarantine** means the command is stored with a reason and shown to HQ as "N scores waiting for review from device *Anna (förälder)*". HQ can approve, reject, or compare against the paper protocol. Data is never silently lost.

### 3.4 Revocation

- **"Create new code"**: increments `invite.generation`. New joins with the old QR fail with a friendly message. Existing devices must refresh: on their next online contact they get a 401 `grant_superseded`, and the volunteer is asked to rescan. The HQ UI can choose to **keep currently joined devices** when it rotates a code that was posted in a shared WhatsApp group.
- **Per-device revoke**: lists every device per station (name, joined time, last sync, command count) and revokes a single one.
- **Online push**: devices poll or keep an SSE connection. A revocation reaches online devices within seconds, and offline ones on their next sync. This is the inherent limit of offline operation. Quarantine closes the gap.

### 3.5 Join flow and abuse limits

1. Scan QR, open `/j/<secret>`, enter a display name ("Anna, förälder") and optionally "Log in with ScoutID" to attach `mno`.
2. If `require_approval` is on, HQ approves the device first. Use this for competitions that print QR codes on public signs.
3. The grant is issued. The client pre-caches the competition, its stations and the patrol list (03 §3).

Rate limits, enforced in the app with `rate-limiter-flexible` 11.2.2 on a Postgres store (so they hold across instances), plus Traefik on option C:
- `/j/*`: 10 req/min per IP, plus a global failed-lookup counter that alerts on more than 100 misses per hour.
- `/sync/*`: 60 req/min per device.

Invite secrets have 128 bits of entropy, so enumeration is not feasible. The rate limits are for DoS protection.

### 3.6 Start & finish tablets and HQ screens

These use the same mechanism with `role = startfinish` (or `hq_viewer` for a read-only HQ screen). They are paired by an organiser who is logged in with ScoutID and clicks "Pair this device" or shows a QR to the tablet. No ScoutID session is placed on a shared device. Grant `exp` is event end + 24 h. The client offers an optional **local screen-lock PIN** (4–6 digits, held only on the device) to cover a tablet left unattended. When the event is closed, all of its grants are revoked automatically.

### 3.7 Patrol leaders and followers

| Link | Format | Grants |
|---|---|---|
| **Follow link** `/f/<token>` | 128-bit random. Stored hashed. One per patrol. Can be rotated. | Read-only view of one patrol's own progress. Shows no personal data beyond the patrol name and the member first names the organiser allows. |
| **Manage link** `/m/<token>` | 128-bit random. Stored hashed. Emailed or sent by SMS to the registered contact. Valid until the competition closes. | Edit the patrol registration, members and contacts. Equivalent to `patrol_leader`. Can remove a member, not restore one. |
| ScoutID | session | `patrol_leader` for patrols whose contact `member_no` matches. |

The links of a removed patrol say only that it is removed, and work again when it is restored (02 §18).

All link pages send `Referrer-Policy: no-referrer` and `X-Robots-Tag: noindex`, and pages use `<meta name="robots" content="noindex">`.

---

## 4. Authorisation model

Roles are granted **per competition** (`competition_role(competition_id, principal, role, station_ids?)`), where the principal is a `member_no` or a `device_id`. The only global role is `platform_admin`, held by operators and used under audit. Creating a competition needs no role: any logged-in ScoutID user may do it (§2.4). The backend enforces permissions in a single policy service (`can(principal, action, resource)`). The client hides controls it cannot use but never enforces anything itself.

**Permission matrix** (✔ allowed, ◐ restricted, as footnoted, – denied)

| Action | Owner | Organiser | HQ | Start/Finish | Station vol. | Station lead | Patrol leader | Follow link | Public |
|---|---|---|---|---|---|---|---|---|---|
| Create competition (any logged-in ScoutID user) | – (global) | – | – | – | – | – | – | – | – |
| Delete / transfer ownership | ✔ | – | – | – | – | – | – | – | – |
| Edit settings, stations, scoring rules | ✔ | ✔ | – | – | – | – | – | – | – |
| Change the owning organisation (§2.4) | ✔ | – | – | – | – | – | – | – | – |
| Invite / remove organisers & HQ | ✔ | ◐¹ | – | – | – | – | – | – | – |
| Create/rotate station & tablet invites, revoke devices | ✔ | ✔ | – | – | – | – | – | – | – |
| Give / remove the role of station lead | ✔ | ✔ | ✔ | – | – | – | – | – | – |
| Import patrols / view all contact data | ✔ | ✔ | ◐² | – | – | – | – | – | – |
| Register / edit own patrol | ✔ | ✔ | – | – | – | – | ◐³ | – | ◐⁴ |
| Remove a patrol, restore a patrol or member | ✔ | ✔ | –¹⁰ | – | – | – | – | – | – |
| Permanently delete a removed patrol or member | ✔ | – | – | – | – | – | – | – | – |
| Record start / finish times | ✔ | ✔ | ✔ | ✔ | – | – | – | – | – |
| Record / correct station scores | ✔ | ✔ | ✔ | – | ◐⁵ | ◐⁵ | – | – | – |
| Decide conflicts, correct others' scores | ✔ | ✔ | ✔ | – | – | ◐⁹ | – | – | – |
| Review quarantine, override scores | ✔ | ✔ | ✔ | – | – | – | – | – | – |
| Upload protocol photo | ✔ | ✔ | ✔ | ✔ | ◐⁵ | ◐⁵ | – | – | – |
| View all scores (unpublished) | ✔ | ✔ | ✔ | ◐⁶ | ◐⁵ | ◐⁵ | – | – | – |
| View own patrol progress | ✔ | ✔ | ✔ | ✔ | – | – | ✔ | ✔ | – |
| View live results (if toggle on) / ceremony | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ | ✔ |
| Send SMS/email to participants | ✔ | ✔ | ◐⁷ | – | – | – | – | – | – |
| Export / erase personal data, close competition | ✔ | ◐⁸ | – | – | – | – | – | – | – |

¹ Organisers can invite HQ and organisers, but cannot remove the owner. ² HQ sees an emergency contact phone number only during the event window. ³ Own patrol only, until registration closes. ⁴ Self-registration only when the competition opens public registration. ⁵ Only for the stations in the grant. ⁶ Start/finish sees timing data and patrol status only. ⁷ Event-day templated messages only, with a quota. ⁸ Export only. Erasure is reserved for the owner. ⁹ At their own station only, with a connection, and not what HQ has decided (ADR-0008). A station lead joins with an invite of its own, or is given the role. ¹⁰ HQ staff can remove members in the patrol's form, but not restore them or see what is removed.

Every write records `actor` (member_no or device_id plus display name), `via` (session or grant jti) and `received_at` in an append-only audit log. That log is the basis for score tamper investigation.

---

## 5. Threat model highlights

| Threat | Mitigations |
|---|---|
| **Score tampering**: a volunteer edits another station's score, or a patrol member forges scores | Station scope in the grant. Device-signed commands. Per-device hash chain and `seq`. Append-only audit log, so every correction keeps the original. HQ can diff against protocol photos. Abnormal-pattern flags such as scores outside the allowed range or a burst of edits. |
| **Token leakage through photos of QR signs** or a forwarded group chat | QR codes are not meant for public posting: the UI prints them on the volunteer sheet, not on the station sign. `max_devices`, `require_approval`, a validity window, the device list showing who joined, one-click rotation, quarantine. A leaked QR gives only *station-scoped* write access, and every device is named and revocable. |
| **Enumeration of follow, manage and invite links** | 128-bit random tokens stored as hashes. Rate limiting with alerting on miss bursts. Constant-time lookup by hash. `noindex`, no-referrer. |
| **CSV/xls import attacks**: macro or formula injection, zip bombs, XXE, parser CVEs | Parsing happens **client-side** (SheetJS, pinned version) in a Web Worker. Only allowlisted columns are sent to the API, as JSON. The server never parses the xls in v1. If server-side parsing is ever added, it gets size limits (5 MB), no XXE, no formula evaluation, and its own process. CSV **exports** prefix cells that start with `= + - @ \t \r` with `'` to block formula injection. |
| **XSS from user content** (patrol names, station descriptions, chat-like notes) | The SPA framework escapes output by default, and raw HTML rendering is banned by lint. Strict CSP: `default-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'` (no inline scripts, nonces only if needed). Markdown in descriptions passes through an allowlist sanitiser. Session cookies are httpOnly, and grants are useless without the non-extractable key. |
| **Abuse of SMS/email sending** (spam, cost blow-up, phishing through our sender name) | Only organisers can send, to a competition's own registered contacts only, never free-text recipients. Per-competition quota (default 300 SMS/event) and global daily cap with alerting. Templates with a fixed sender and footer. The provider's spend cap is set at the account level. Self-service registration confirmations are rate-limited per IP and per recipient. |
| **Account takeover / session theft** | BFF with httpOnly `__Host-` cookie, SameSite=Lax, CSRF tokens, session rotation, HSTS preload. No ScoutID tokens in the browser. |
| **Privilege escalation through stale memberships** | Kår roles only gate *creation*. Competition rights are explicit grants, and changes are audited. |
| **Supply chain** | Renovate with exact pins, `npm ci` from the lockfile, `npm audit` in CI, Trivy image scan, pinned action SHAs, signed provenance and SBOM (§7.6). |
| **DoS on event day** | App rate limits (plus Traefik or the platform's edge). Max-instance cap so that cost cannot run away. Public results are cached (1–5 s TTL) and served by cached polling or a single SSE fan-out. Offline-first clients keep working without the server. |

---

## 6. Privacy & GDPR

### 6.1 Roles and legal basis

- **Controller:** the [owning organisation](../../GLOSSARY.md#people-and-roles) of a competition. A kår or district already processes the same members' data in Scoutnet.
- **Processor:** the legal entity operating scouttavling.se. **Decision (2026-10-15):** normally the **scout district** (distrikt) is the formal operator; Scouterna or an ideell förening are acceptable alternatives. A private individual acting as processor for many kårer is a real liability risk. A standard **personuppgiftsbiträdesavtal (PUB-avtal)** is accepted in the UI by the owner when creating the first competition for a kår, and is versioned and recorded.
- **Sub-processors** (EU regions; final list follows the hosting decision, §7): the compute host, the database provider if separate (e.g. Neon), object storage, the email provider, the SMS provider, error tracking, ScoutID/Scouterna (identity). They are listed on a public page.
- **Legal basis:** *legitimate interest* / the kår's membership agreement for running scout activities (Art. 6(1)(f), backed by a short balancing test document) for participants and contacts. *Consent* is not used for children's core participation data. Consent is used only for optional things, such as the volunteer phone number or showing first names on public results. Photos of people are not part of the product; protocol photos are of paper.
- **Children:** names, patrol and kår only. **No birth data is stored at all** (organiser decision 2026-10-15). Public result pages show **patrol name + kår** by default. Individual names are never public.

### 6.2 What we store and what we never store

| Category | Stored | Never stored |
|---|---|---|
| Participants (8–18) | first and last name, patrol, kår, optional allergy/medical **free text only if the organiser enables it** (marked sensitive, HQ-only, deleted early) | personnummer, address, birth date **and birth year**, photos of people |
| Contact persons / patrol leaders | name, phone (E.164), email, optional member_no | address, personnummer |
| Organisers (ScoutID) | member_no, name, email, phone (opt-in), kår role snapshot | birthdate, picture, troop/patrol memberships |
| Representatives of organisations outside Scoutnet | member_no, also before the first login; who added it and when | personnummer: a number that looks like one is refused |
| Volunteers | self-chosen display name, optional member_no, device id | — |
| Criminal-record check status (*utdrag ur belastningsregistret*) | **never** | **never**, and never uploaded |

### 6.3 Data minimisation in import (contract for client and backend)

- **Client-side parsing with an allowlist:** the import wizard maps columns to `{firstName, lastName, memberNo, patrolName, groupName, contactName, contactPhone, contactEmail}`. Every other column is **dropped in the browser before any request**. Columns that look like personnummer (`\d{6,8}[-+]?\d{4}`), addresses or "belastningsregister" are highlighted in red, labelled "sent to the server: never", and cannot be mapped.
- The server import schema (Valibot `v.strictObject` in `packages/schema`) **rejects unknown fields** and validates that no value matches a personnummer pattern, as defence in depth.
- Birth dates and birth years (including a trailing year in free-text member lists) are stripped in the browser and never uploaded.

### 6.4 Retention schedule

> **Status v0.1:** this table is the original proposal. The 90-day rule for participants and contacts is decided and must be built before `1.0.0` ([ADR-0011](../adr/0011-personal-data-removed-after-90-days.md)). **No automatic retention job exists yet:** until then removal is manual and owner-only per edition ("Ta bort personuppgifter", 05 §4). Implemented: expired sessions are deleted at every login, phones forget a competition when disconnected and a week after their permission expired (§12). Everything else in this table is an open decision (§12).

| Data | Retention | Mechanism |
|---|---|---|
| Participant and contact personal data | **90 days after the competition is closed** (or 13 months after the event date if never closed) | Nightly job pseudonymises: names become "Patrull 12 – medlem 3", and contacts are deleted. Results stay, keyed by patrol name and kår. |
| Protocol photos (may contain names) | **30 days after results are published final**, at most 90 days | Object storage lifecycle rule plus DB job. EXIF/GPS stripped at upload. |
| Optional medical/allergy notes | Deleted at **event end + 7 days** | Job. |
| Device grants, invites | Expire at event end + 24 h. Rows deleted after 90 days. | Job. |
| Audit log (`audit_log`, §10.3) | Kept (append-only). What it holds, and why it needn't change when personal data is removed: §10.3. | DB trigger refuses UPDATE/DELETE. |
| Organiser accounts | Deleted **24 months after last login** (with an email warning at 23 months) | Job. |
| Application logs | 14 days, **no PII** | Platform log retention set to 14 days (or Docker `local` driver rotation on a VPS). |
| Backups | Provider PITR (≤ 7 days) plus daily dumps for 14 days and weekly for 8 weeks. Pseudonymisation catches up through the backup expiry (max ~2 months). This is documented in the privacy policy. | restic `forget --keep-daily 14 --keep-weekly 8` (§7.10). |
| Public results (patrol name, kår, points) | Kept as an archive unless the owner deletes them | — |

### 6.5 Data subject rights, logging, hosting location

> **Status v0.1:** an export of a competition's personal data for its owners (JSON, §12), and an owner can permanently delete one patrol or member (05 §4); no structured logger (pino): `lib/server/errorLog.ts` writes the server's errors, one JSON line each (next paragraph; tested against a real database); Traefik has no access log; no gitleaks/personnummer CI check. See §12.

- **Export / erasure:** the owner gets "Export all personal data (JSON/CSV)" and "Erase person" per competition. Requests to the operator are forwarded to the controlling kår. Site admins can run "Ta bort personuppgifter" on the owners' behalf from `/site-admin` (closed editions only, typed confirmation, reason required, audited; §10). The target turnaround is under 30 days.
- **The error log as built:** `logError` is the only way the server writes an error, which a lint rule (`no-console`) checks. A line holds the fixed name of the place, for a request its id, route pattern and method, and from the error only its class, code, constraint, table, column, PostgreSQL routine and parameter number, the SQL with placeholders, the stack frames, and the same for its causes. It never holds an error's message or PostgreSQL's `detail`. Errors outside a request are logged the same way.
- **Logging without PII:** logs carry internal UUIDv7 ids (user, device, competition) and request ids. They contain no names, phone numbers, emails, member numbers, tokens or invite secrets. pino `redact` paths plus a test that scans captured logs for names, emails and personnummer shapes enforce this. Secrets in `/j/`, `/f/`, `/m/` paths are masked in the app's request log. Platform access logs are configured not to keep them (Traefik `accesslog.fields.names.RequestPath=drop` on a VPS; on serverless platforms, request-path logging is excluded or the log bucket is kept to the 14-day, maintainer-only retention).
- **Location:** all data and backups are in EU regions of the chosen providers (§7.2 H1). No CDN is used for authenticated content.
- **Repository hygiene:** the new repo already contains a **real Scoutnet export (`*.xls`) with personal data**. Delete it from the working tree (it is untracked, so it must never be committed), and add to `.gitignore`: `*.xls`, `*.xlsx`, `*.csv`, `/data/`, `/imports/`, `.env*`. Test fixtures must be synthetic and live in `apps/web/tests/fixtures/` with an explicit `!` exception. Add `gitleaks` plus a simple pre-commit/CI check that fails on personnummer-shaped strings.

---

## 7. Hosting, deployment and operations

**Hosting is deferred** (product owner, 2026-10-15; still open 2026-12-29, with Scouterna's own web services as the hope, [ADR-0002](../adr/0002-portable-app-one-instance.md)). This section fixes the *requirements* and compares *options*. The application is one OCI image (02 §1) plus Postgres (images included; a bucket only if uploads grow a lot, 05 §6), so the choice can be made late and changed later without code changes.

### 7.1 Load expectations

Peak for a single competition: about 60 patrols, about 30 volunteer devices, 2–3 start/finish tablets, and maybe 200–500 public viewers during the ceremony. Several competitions may run on the same weekend, which means fewer than 200 devices and fewer than 2,000 viewers in total. Write load is tiny (well under 10 commands/s). The real challenges are **availability on event day** and **public fan-out during the ceremony**, not throughput. Between events (most of the year) the load is close to zero, so **scale-to-zero** is the main cost lever.

### 7.2 Requirements for any host

| # | Requirement |
|---|---|
| H1 | **EU data residency** for app, database, object storage, logs and backups. An EU-owned provider is preferred (see open question in 01 §6). A DPA must be available. |
| H2 | Runs a standard **OCI container** (linux/amd64; arm64 is a bonus) with env-var configuration and a platform secret store. |
| H3 | **Long requests for SSE: ≥ 60 min** per request, HTTP/2 or HTTP/1.1 streaming without buffering. The app recycles streams at about 55 min (02 §3). |
| H4 | **Scale to zero** between events, *and* **pin min-instances = 1** during live events (set by the `event-mode` deploy job from the competition calendar) to avoid cold starts. |
| H5 | Either ≥ 250 concurrent requests per instance, or acceptance that anonymous public results use cached polling instead of SSE (02 §3). |
| H6 | Postgres 18 with a **pooled URL** and a **direct (session) URL** (02 §1). PITR or 15-min backups during events. |
| H7 | An external **scheduled HTTP trigger** (5 min + nightly) for `/internal/jobs/tick` (02 §8), and a way to run a **one-shot job** (migrations, `pg_dump`). |
| H8 | Only if uploads grow a lot (protocol/user photos): an S3-compatible EU bucket with presigned URLs and lifecycle rules. Not needed for v0.1, where images live in Postgres. |

### 7.3 Options compared

| | **A. Google Cloud Run** (europe-north1, Finland) + **Neon** (Frankfurt) | **B. Scaleway** Serverless Containers + Serverless SQL (fr-par / nl-ams) | **C. VPS fallback**: e.g. Hetzner Cloud (hel1/fsn1), Docker Compose + Traefik v3.7.16 + self-hosted Postgres |
|---|---|---|---|
| Scale to zero / min-instances | Yes / yes (`--min-instances`) | Yes (after 15 min idle) / yes (`min_scale`) | No (always on) / n/a |
| SSE (H3) | 60-min request timeout max | 60-min request timeout max | Unlimited |
| Concurrency per instance (H5) | Up to 1,000 | **80 max**, so public viewers use cached polling | Unlimited |
| DB | Neon: pooled (`-pooler`) + direct URLs, scale to zero after 5 min (can be disabled on paid plans), PITR 7 days on Launch | Serverless SQL: scale to zero, 7 days of backups included. **NOTIFY delivery best-effort** (hence the polling backstop in 02 §3). Or Scaleway Managed PostgreSQL (always on). | Postgres 18.6 container on the same VM, `pg_dump` + restic 0.19.1 |
| Scheduler / jobs | Cloud Scheduler, Cloud Run Jobs | Cron triggers, Serverless Jobs | systemd timers / cron |
| Ops burden | Lowest | Low | OS patching, TLS, backups are ours |
| Ownership | US-owned (EU region, SCCs) | **EU-owned** | EU-owned |

**Database options, independent of compute:** serverless or managed EU Postgres (Neon, Scaleway Serverless SQL or Managed PostgreSQL, Google Cloud SQL, Aiven) or self-hosted on a VPS. **Object storage:** any S3-compatible EU bucket (Scaleway Object Storage, Hetzner Object Storage, GCS with HMAC keys).

**Guidance, not a decision:** A and B meet every requirement at the lowest idle cost. B is preferred if EU ownership matters to the district as processor. A has the most generous concurrency. C is the fallback if a volunteer wants full control or a flat bill. It is also the cold standby for A/B (§7.9). The phase-0 spike (01 §7) deploys the same image to A or B **and** C, so the decision is made on measured cold starts and SSE behaviour.

### 7.4 Runtime stack (pinned versions, 2026-10-15)

| Component | Version |
|---|---|
| Base image | `node:24.22.1-trixie-slim`, pinned by digest, non-root user |
| App | SvelteKit 3.1.0 + adapter-node 6.0.0 (02 §1); openid-client 6.8.8, jose 6.2.12, Drizzle ORM 0.45.4, postgres.js 3.4.9, pg-boss 12.38.0 |
| Database | **PostgreSQL 18.6** (managed or `postgres:18.6` image), migrations with **drizzle-kit 0.31.11** |
| Reverse proxy (option C only) | **Traefik v3.7.16**, Let's Encrypt, HSTS, rate-limit middleware. Serverless platforms terminate TLS themselves. |
| Backups (option C, and the offsite dump for A/B) | **restic 0.19.1** |
| Uptime monitoring | **Uptime Kuma 2.5.6** or any EU hosted monitor |
| Error tracking | **GlitchTip 6.1.8** (self-hosted on C, or GlitchTip's hosted service) or Sentry SaaS EU region, via `@sentry/sveltekit` 11.8.0 |
| Metrics (optional, C only, phase 2) | **Prometheus 3.15.0** + **Grafana 13.2.4**. On A/B, platform metrics suffice. |
| Local ScoutID | **Keycloak 26.8.0** + **scoutid-keycloak-provider v1.0.1** (provider repo's Docker Compose) |

Changes from gokapp: no `ddl-auto=update` (drizzle-kit migrations); no `:latest` tag (deploy by digest); no defaulted DB password; on option C the Traefik dashboard is off and the Docker socket goes through a read-only socket proxy.

### 7.5 Email and SMS

- **Email:** an EU transactional provider such as **Scaleway Transactional Email** (FR) or **Brevo** (FR), sending from `noreply@scouttavling.se` with SPF, DKIM and DMARC `p=quarantine`. Volume is low (hundreds per month), so this is likely free or under €5. Sent through SMTP (nodemailer) so the provider can be swapped.
- **SMS (optional):** e.g. **46elks** (Swedish, pay-as-you-go REST API, alphanumeric sender "Scouttavl"). Third-party sources put cost around 0.5–1 SEK per SMS; confirm on 46elks pricing. A hard monthly spend cap on the account plus app quotas (§5). SMS is optional per competition, and **email-only is the fallback**.

### 7.6 CI/CD

> **As built (v0.1):** `ci.yml` on every PR and on `main`: `svelte-check`, `tsc -p apps/web/tsconfig.tools.json`, ESLint (module boundaries included), Prettier, Vitest, migration drift, the database tests (`REQUIRE_DB=1`), the UAT on a production build, and an image build without push. `e2e-nightly.yml` runs the dev-server e2e suites (`apps/web/scripts/e2e-dev.sh`) nightly and on demand. `release-please.yml` keeps the release PR (SemVer from Conventional Commits) and, on release, calls `container.yml`, which pushes `ghcr.io/…:<version>` with SBOM and build provenance. All actions are pinned to commit SHAs. Deploy is **pull-based** on the VPS: a systemd timer runs `scripts/auto-deploy.sh` hourly Monday to Thursday, 08–20 Europe/Stockholm, and never Friday to Sunday. The weekday is checked again in the script. It deploys the newest `vX.Y.Z` tag only if the image's OCI revision label equals the tag's commit. It checks out the tag, pins `APP_IMAGE` to the digest and runs `scripts/deploy.sh` (guards in 04 §11). On failure it redeploys the previous release and skips the failed version. GitHub holds no server credentials. The release image has **no origin baked in**: behind Traefik's TLS, SvelteKit's CSRF check uses `https://<Host>`, so one image serves any `DOMAIN` (verified: same-site posts accepted on two domains, a cross-site origin refused with 403). Guide: `docs/dev/DEPLOY.md`. Also on every PR: a **secret scan** of the full git history (gitleaks, pinned by digest; `.gitleaksignore` lists reviewed false positives), a **personal-data scan** of every committed file (`scripts/check-personal-data.ts`: spreadsheets/CSV, and personnummer/samordningsnummer with a real date and valid check digit) and **`npm audit --omit=dev --audit-level=high`** (production dependencies; dev tools are reviewed by hand). **Not built:** Testcontainers, dependency-cruiser, CodeQL, Trivy, Renovate/Dependabot, staging, event-mode, and a freeze tied to the competition calendar (the Monday–Thursday window stands in for it).

The proposal:


1. `ci.yml` on PR: `actions/checkout@v7.0.1`, `actions/setup-node@v7.1.0` (Node 24.22.1, npm cache), `npm ci`, typecheck, lint, dependency-cruiser, Vitest (unit + property), integration tests (Testcontainers `postgres:18.6`), Playwright e2e against the built container, `gitleaks`, personnummer-pattern check, CodeQL for JS/TS (`github/codeql-action`, current bundle v2.27.2).
2. `release.yml` on push to `main`: `docker/setup-buildx-action@v4.4.1`, `docker/metadata-action@v6.2.0`, `docker/build-push-action@v7.4.0` with a multi-stage Dockerfile (build, then `npm prune --omit=dev` into the slim runtime stage), `provenance: mode=max` and `sbom: true`. It pushes to `ghcr.io/<org>/scouttavling:<git-sha>` and `:<semver>` (immutable; never deploy `:latest`), scans with `aquasecurity/trivy-action@v0.36.0` (fail on HIGH/CRITICAL with a fix available), and attests with `actions/attest-build-provenance@v4.2.2`. All actions are pinned to commit SHAs with the version in a comment, and Renovate updates them. Cloud credentials use OIDC workload identity federation where the platform supports it, otherwise an Environment-scoped API key.
3. **Deploy** (staging automatic, prod via `workflow_dispatch` behind a GitHub Environment with a required reviewer), always **by image digest**:
   1. Run migrations as a one-shot job with the same image (`drizzle-kit migrate` on `DATABASE_URL_DIRECT`). Migrations are expand/contract, so the previous revision and N-1 clients keep working.
   2. Roll out: on A/B, a new revision that gets traffic only after `/readyz` passes; rollback means routing traffic back to the previous revision. On C, `deploy.sh <digest>` over a restricted SSH key: pull, `docker compose up -d`, health check, automatic rollback.
4. **`event-mode on|off`** job: sets min-instances = 1 (and disables DB scale-to-zero where supported) from Friday 12:00 before a scheduled competition until it closes. It runs from the competition calendar, with a manual override.
5. **Change freeze:** no prod deploys from Thursday 18:00 until the end of any weekend that has a competition scheduled. The deploy job checks the competition calendar API and refuses during a freeze, with an override for hotfixes.

### 7.7 Environments and secrets

| Env | Domain | Data | ScoutID |
|---|---|---|---|
| local | localhost | synthetic seed, `postgres:18.6` in Docker | dev / local Keycloak |
| staging | staging.scouttavling.se | synthetic, reset weekly (on A/B it scales to zero and costs about nothing) | dev |
| prod | scouttavling.se | real | prod |

Secrets (DB URLs, ScoutID client secret, grant signing key, session/cookie encryption key, S3 keys, SMTP/SMS keys, job-tick secret, restic password) live in the **platform secret store** (Secret Manager, Scaleway Secret Manager), or on C in `/etc/scouttavling/prod.env` (mode 600). They are mirrored in a shared password manager (Bitwarden organisation) that at least two maintainers can access, and are never in the repo. The grant signing key is a PEM injected as a secret file or variable.

### 7.8 Monitoring and alerting

- **Uptime monitor on a different provider from the app** (Uptime Kuma on a small VM or home server, or an EU hosted monitor). It checks `/healthz`, TLS expiry, DNS, the login redirect and the public results page. It checks every 60 s in event mode and every 10–15 min otherwise, since each check is a short request that ends billing immediately on A/B. Alerts go to the maintainer email and a Signal/Telegram/ntfy channel.
- `/healthz` (liveness, no DB) and `/readyz` (DB reachable, migrations current). `/internal/status` (authenticated JSON) reports sync errors, quarantine count, SMS sent, failed invite lookups, queue depth and listener state. Uptime Kuma keyword checks on it are enough for v1.
- **Logs:** pino JSON to stdout, collected by the platform (or the Docker `local` driver on C), with retention set to 14 days.
- Error tracking through GlitchTip/Sentry, with PII scrubbing on both client and server.
- Event-day alert thresholds: health down for 2 min, sync error rate above 5%, quarantine above 20, SMS above 80% of quota, job queue older than 10 min.

### 7.9 Event-day runbook (summary)

**T−7 days:** organiser runs the "event readiness" checklist in the app: stations configured, invites generated, volunteer sheets printed, **blank paper protocols printed for every station**, and start/finish tablets paired and synced. The operator confirms the freeze window, checks that `event-mode` is scheduled, and checks that the last restore test passed within the last 30 days.

**T−1 day:** devices are paired and pre-cached, which proves the offline path works. `event-mode on` is verified (one warm instance, DB not suspending). Lower the DNS TTL to 300 s.

**During the event:**

| Situation | Action |
|---|---|
| Server unreachable | Clients keep recording offline (signed commands queued), so stations and start/finish continue as normal. HQ switches to tablet-local results if they have been synced to the HQ device, otherwise to paper. Live public results pause, shown as "uppdateras snart". |
| Bad release | Route traffic back to the previous revision (A/B) or `deploy.sh <previous digest>` (C). Migrations are expand-only during the freeze, so no DB rollback is needed. |
| Platform or region down for more than 30 min | Deploy the same image digest to the **cold standby** (another region of the same platform, or a prepared option-C VM from cloud-init), point it at the database (or a restore of it), switch DNS. Target **RTO 45 min**. |
| Database lost or corrupted | Managed: **PITR** to just before the incident (new branch or instance), then repoint the app. Self-hosted: restic restore of the latest `pg_dump`. **RPO**: minutes with PITR, 15 min with dumps. Devices then resync, and because commands are idempotent nothing is double-counted. |
| Device lost or stolen | HQ revokes the device and re-invites a replacement. Unsynced data on the lost device is recovered from that station's paper protocol. |
| Leaked QR | Rotate the code, keep current devices, review the device list and quarantine. |
| Tablet battery dead | Pair a spare tablet (unsynced data is lost, so use paper for that interval). Tablets should sync every few minutes when online. |

**After the event:** close the competition, which revokes grants and starts the retention clocks. `event-mode off`. Run a short retro and log incidents.

The analog fallback is part of the design: **every scoring screen has a printed paper equivalent**, and protocol photos plus quarantine review reconcile the two.

### 7.10 Backups

- **Managed DB (A/B):** provider PITR (Neon Launch 7 days; Scaleway Serverless SQL 7 days of backups included), plus a provider-independent **nightly `pg_dump -Fc`**. The dump runs every 15 min while a competition is LIVE, as a one-shot job using the same image plus `pg_dump`. It goes through restic to an S3 bucket at a **different provider**, so a lost account or provider does not lose the data.
- **Self-hosted (C):** the same `pg_dump` + restic schedule, to a bucket in a different location from the VM (e.g. VM in hel1, bucket in fsn1).
- Retention as in §6.4 (`restic forget --keep-daily 14 --keep-weekly 8`), with a separate restic password.
- Photos: bucket versioning is not needed. A weekly copy is kept only while photos exist, so retention applies.
- **Monthly automated restore test** into staging, monitored as a push check.

### 7.11 Cost estimate (EUR, excl. VAT)

Rates checked on 2026-10-15 where an official page gave them: Cloud Run tier-1 regions (incl. europe-north1) cost $0.000024/vCPU-s and $0.0000025/GiB-s, with 180k vCPU-s and 360k GiB-s free per month. Scaleway Serverless Containers cost €0.00001/vCPU-s and €0.000002/GB-s, with 200k vCPU-s and 400k GB-s free. Neon Launch costs $0.106/CU-hour and $0.35/GB-month. **Not verified:** Scaleway Serverless SQL per-vCPU rates (the docs point to the console estimate) and current Hetzner prices. Hetzner repriced twice in 2026 and its cost-optimised line is reported as unavailable. Those figures are ranges.

An event weekend is assumed to be about 60 h with one warm 1 vCPU / 1 GiB instance and an active DB.

| Item | A. Cloud Run + Neon | B. Scaleway serverless | C. Hetzner VPS |
|---|---|---|---|
| Compute, between events | ~0 (free tier) | ~0 (free tier) | 6–15 (4 vCPU/8 GB) |
| Compute, per event weekend | 0–5 (216k vCPU-s, partly free) | 0–2 | included |
| Database, between events | 1–3 (storage, admin use) | 0.1–2 | included |
| Database, per event weekend | 2–7 (0.25–1 CU × 60 h) | 3–10 (range, unverified) | included |
| Staging | ~0 (scales to zero; Neon free plan) | ~0 | 4–6, or share the VM |
| Object storage (photos + backups) | 0–2 | 0–2 | 5–6 |
| Uptime monitor (other provider) | 0–4 | 0–4 | 0–4 |
| Email · domain | 0–5 · ~1.5 | 0–5 · ~1.5 | 0–5 · ~1.5 |
| SMS (optional, e.g. 500 SMS in event months) | 0–40 (SEK 250–500) | same | same |
| **Month without events** | **≈ €3–16** | **≈ €2–15** | **≈ €13–38** |
| **Extra per event weekend** | **≈ €2–12** | **≈ €3–12** | **€0** |
| **Year** (≈ 8 event weekends, excl. SMS) | **≈ €50–290** | **≈ €50–280** | **≈ €160–460** |

Every option is small enough for a kår, district or Scouterna to sponsor. The serverless options are cheapest when events are few, and the VPS is a predictable flat fee.

---

## 8. Migration and rollout from gokapp

gokapp data is per-event and short-lived, and its users are local accounts with no ScoutID link. **We do not migrate personal data.** Old years can be imported into a series' archive with `npm run gokapp:import` (02 §9): station definitions, classes, patrol number/name/kår/class/status and scores, exactly what an archived edition keeps after "Ta bort personuppgifter" (05 §4). Members, contacts, notes, payments and users are never read.

| Phase | When (indicative) | Content | Exit criteria |
|---|---|---|---|
| 0. Foundations | Nov 2026 | Repo hygiene (§6.5), CI, phase-0 spike (01 §7) on a serverless container and a VPS, **hosting decision**, staging, ScoutID dev client requested (email §2.7), DPA draft reviewed with Scouterna | Login with dev ScoutID on the test server (scouttavling.thengt.se); hosting chosen |
| 1. MVP | Dec 2026 – Feb 2027 | Organiser flows, import wizard, device grants, offline scoring, start/finish, public results | Simulated event with 30 devices on staging, including a server kill and restore drill |
| 2. Pilot | Spring 2027, **one friendly competition** (a single kår, ~20 patrols) | Run **parallel to gokapp**: gokapp stays the system of record, scouttavling.se is used by the same volunteers, and paper protocols are mandatory | Results match. No lost commands. Volunteer survey. |
| 3. Early adopters | Spring/summer 2027 | 3–5 competitions incl. a multi-day hajk. gokapp is still available on request. | Two weekends with no Sev-1 incident |
| 4. Default | Autumn 2027 | New competitions only on scouttavling.se. gokapp becomes read-only, then archived. | — |
| 5. Decommission | ≤ 6 months after phase 4 | Export gokapp results to static archive pages (patrol names and kår only), wipe the gokapp DB, stop the gokapp host | DB deletion confirmed |

**Responsibilities:**
- **Organisers/operators** import finished gokapp years into the series archive with `npm run gokapp:import` (02 §9): no personal data is read, and the ranking is checked against gokapp's before anything is written.
- **Ops (this section)** runs both stacks during phases 2–4 on separate hosts and accounts. gokapp stays on its current compose/Traefik host. `gokapp.<domain>` keeps working until decommission.
- **Competition owners** re-import participants from Scoutnet with the new wizard, which is how data minimisation applies from day one.

**Pre-production checks:** a ScoutID prod client, a signed DPA template, a published privacy policy and sub-processor list, a restore test passed, and an external security review of the grant/sync endpoints (a volunteer pentest by someone in the Scouterna IT network is fine).

---

## 9. Contracts for other sections (checklist)

1. **Session (organisers):** `__Host-sid` httpOnly cookie (session in Postgres), CSRF header `X-XSRF-TOKEN`, `/auth/login|callback|logout` in the SvelteKit server, `GET /api/v1/me` → `{memberNo, name, groups:[{groupNo, name}], roles:[{competitionId, role, stationIds?}]}` (`groups` = selectable owning organisations).
2. **Invite:** `/j/<128-bit secret>`. `POST /api/v1/join {secret, displayName, publicJwk, nonceSig}` → `{grant, serverKeys}`.
3. **Device grant:** ES256 JWS, `typ: st-grant+jwt`, claims `jti, sub(device), cid, role, stations[], gen, exp, cnf.jkt`.
4. **Signed command:** ES256 JWS from the device key, `typ: st-cmd+jwt`, claims `cmd, id(UUIDv7), seq, prev, at, cid, station, body`. `POST /api/v1/competitions/{cid}/sync/commands` is idempotent on `id` and returns per-command `accepted | duplicate | conflict | quarantined(reason) | rejected(reason)` (01 C1).
5. **Roles:** `platform_admin` (global), and per competition `owner, organiser, hq, startfinish, station_volunteer, patrol_leader`, plus link capabilities `follow` and `manage`, and `public`. Single policy service enforcing §4.
6. **Links:** follow `/f/<128-bit>`, manage `/m/<128-bit>`, stored hashed, `noindex`, `no-referrer`.
7. **Import:** client-side allowlisted columns only. The server rejects unknown fields and personnummer patterns.

## 10. Owners, site admin and the audit log

Built in v0.1 (2026-10-26), decided with the product owner. Code: `apps/web/src/lib/server/ownership.ts`, `siteAdmin.ts`, `audit.ts`, `memberActions.ts`, `scripts/site-admin.ts`; routes `/site-admin/**`. Tests: `src/lib/server/siteAdmin.db.test.ts`, `e2e/site-admin.e2e.ts`.

### 10.1 Owners manage owners

- A competition (edition) and a series each have **owners** and **organisers** ("Ägare och arrangörer" in Inställningar and on `/admin/series/<slug>`). Owners add a co-owner by member number (the person must have logged in once, same rule as before), change roles (owner ↔ organiser), remove people and **transfer** ownership (the owner becomes organiser). Organisers can add and remove organisers and leave, never touch an owner. Removal and transfer ask for confirmation.
- Series owners live in `series_member` (owner/organiser). A series without rows is initialised lazily from its editions' owners/organisers (`ensureSeriesMembers`). Access to the series page is unchanged (owner/organiser of any edition) plus series members.
- **Invariant: at least one owner at all times.** `changeMembers()` is the only write path. It holds the competition alone (02 §19), or locks the series row, applies a list of operations, re-counts owners from the database and rolls back if none is left. Concurrent demotions are serialised by the lock (tested: two owners leaving at the same time leave exactly one). The UI only explains the rule; the server enforces it.

### 10.2 Site admin

- **To change ([ADR-0013](../adr/0013-site-admins-activate-their-role.md)):** site admins will activate the role on the web when they need it. As built in v0.1:
- **Granted and revoked only on the server command line**, never from the web. The person must have logged in once.

  ```sh
  cd apps/web
  npm run site-admin:grant  -- 3000001 --reason "Driftansvarig för scouttavling.se"
  npm run site-admin:revoke -- 3000001 --reason "Slutar som driftansvarig"
  npm run site-admin:list
  # production, inside the running app container (DATABASE_URL is already set there):
  docker compose --env-file .env.prod -f compose.yaml -f compose.prod.yaml exec \
    -e SITE_ADMIN_OPERATOR="$USER" app npm run site-admin:grant -- 3000001 --reason "…"
  ```

  Stored in `site_admin` (`user_id`, `granted_at`, `granted_by` = `cli:<os user>`, `reason`). The image contains the script, the modules it imports (Dockerfile) and `postgres`; it does not need the SvelteKit build. Revoking also ends the admin's temporary accesses. It waits for what the admin is saving (02 §19), and if that takes too long it changes nothing and says so.
- `/site-admin` answers **404** to everyone else (also logged out), and the "Plattformsadmin" link is only rendered for site admins. Every action re-checks.
- What a site admin can do, each with a **required reason (≥ 10 characters, without member numbers or personnummer: §10.3)** and an audit row:
  1. Search competitions, series and users (name, address, member number) and see owners, organisers, status, last activity (newest `change_log` row), anonymised yes/no and patrol count.
  2. Add, change or remove owners of any competition or series, e.g. when the owner has left. The ≥ 1 owner rule still holds; **"Ersätt ägare"** adds the new owner and removes the old, who must be an owner, in one transaction. They can also change a competition's **owning organisation** for its owners (§2.4).
  3. **Suspend / reopen a competition** (`competition.suspended_at`): public pages (`/t`, `/r`, registration, `/m`, `/folj`, `/p`, `/j`) answer 423 "Tävlingen är tillfälligt avstängd", field snapshot/sync and joining answer 423 (commands stay in the phones' outbox), and every change that organisers make to it is refused, also from the series page (423, by `requireCompetition` and by the entry for changes, 02 §19). Organisers can still look, with a banner, and its owners can export the personal data. What the series shares, such as its look and its owners, can still be changed, and so can its other editions.
     **Suspend / reopen a user** (`app_user.suspended_at`): all sessions are deleted, `readSession` ignores suspended users and login (`createSession`) is refused. Their roles stay.
  4. **Remove personal data on behalf of the owners** (GDPR requests forwarded by the district): the same `anonymiseCompetition()`, closed editions only, typed confirmation.
  5. **Tillfällig åtkomst**: a site admin does **not** see a competition's admin pages by default (403 like anyone else). They take time-limited access (1, 2, 4 or 8 h, organiser level) with a reason (`site_admin_access`). `requireCompetition` reads it as an extra role source while `expires_at > now()` and it has not been ended, so it expires by itself with no job. The admin sees a banner with the end time; the owners see "Plattformsadmin X har/hade åtkomst … Anledning …" on every admin page for 7 days and in Inställningar → Händelselogg for 30 days.
  6. **Add an organisation outside Scoutnet** with its first representative (`/site-admin/o`, `organisations.ts`). Its identity is the app's own `organisation.id`; the organisation number is unique and stored as ten digits. The representative is stored by member number, in the form login uses, and there need not be an account: it is found through the number whenever it is needed. The app can't tell if the organisation is really a kår or a district, so the site admin checks that first.
  7. **Rename** such an organisation, **correct its number**, and **stop it or open it again** (§10.5).
  8. **Add and remove representatives** of it (§10.4), and see what it owns. The list marks organisations that nobody can act for, because no representative has logged in or all who have are suspended.

### 10.3 Audit log

- `audit_log` is **append-only**: a trigger (in `0000_initial.sql`) rejects `UPDATE`, `DELETE` and `TRUNCATE`; there is no update/delete path in the app. Columns: `at`, `actor_user_id` (null for the CLI), `actor_kind` (`user`/`site_admin`/`cli`), `action`, `target_type`/`target_id`, `competition_id`, `series_id`, `reason`, `details` (jsonb). No foreign keys, so rows outlive what they mention.
- Logged: every owner/organiser change (A), every change of a competition's owning organisation (before and after), every site-admin action and CLI grant/revoke, every organisation added, renamed, given another number, stopped or opened, every representative added or removed, every "Ta bort personuppgifter" (owner or site admin), and every permanent deletion of one patrol or member (ids and counts; a member's id must stay in `details`, 05 §4).
- **Personal data:** rows store **ids only**; names are looked up when the log is read ("Borttagen användare" when the account is gone). The one name stored is a kår's, as owning organisation before or after a change, since kårer are in no table of ours. So a rename is logged with how much got the new name and what was chosen for closed competitions, but not with the names, and a corrected number without the numbers. Removing a competition's personal data therefore never needs to touch the log. The free-text **reason must not contain patrol member names**; every reason field says so. The app can't tell a name, so that is up to the site admin. A representative is logged by the id of their row, and of their account if there is one, never by member number. The row about a removal is then what tells who it was, or that nobody had ever logged in with the number. Every site admin's reason, also on the command line, is refused if it holds a member number that has to do with it (typed beside it, or of somebody with a role in the competition or the series, of the organisation's representatives, or of the person it is about), or what could be another one or a personnummer; the number of the organisation it is about is allowed, and when a number is corrected both the wrong and the right one (the rule and its limits: `numberInText` in `lib/identityNumbers.ts`). `keptReason.ts` is the only way to get a reason that `writeAudit` takes. This replaces the "pseudonymise the audit log" job in §6.4 for these rows.
- Read: `/site-admin/audit` (filter by event type, also organisations, site-admin only, competition/series address, date range); owners see their competition's (and series') entries read-only in Inställningar → Händelselogg.

### 10.4 Representatives of an organisation outside Scoutnet

- **Pages:** the [representatives](../../GLOSSARY.md#people-and-roles) have `/admin/o/<id>`, linked from `/admin`. To everybody else it answers 404, the same as for an organisation that doesn't exist. Site admins have `/site-admin/o/<id>`. Both show the same list, with the same two actions (`representativeActions.ts`).
- **Adding** is by member number, checked as for the first one (§10.2), and the person need not have logged in. **Removing** counts at once, since representatives are read each time (§2.4). Neither changes any competition or role.
- **Who must be left:** a representative's change must leave somebody who has logged in and isn't suspended. In practice that stops the only one from removing themselves. A site admin must give a reason, and must leave somebody, but that person need not have logged in. To replace a wrong number, the right person is added first.
- **At the same time:** `addRepresentative` and `removeRepresentative` (`organisations.ts`) take the acting person's account and then the organisation's row `FOR UPDATE`, so changes wait for each other and for a choice of owning organisation that is being saved. Then they take the representatives' accounts `FOR SHARE`, so that a suspension is either seen or waits. Whether the acting person still represents the organisation, or still is a site admin, is checked in the same transaction. Of two who remove each other, the second is no longer a representative and gets 404.

### 10.5 Renaming, correcting and stopping an organisation

- **Where:** `/site-admin/o/<id>`, only for site admins, each with a reason. Code: `renameOrganisation`, `correctOrgNo` and `stopOrOpenOrganisation` in `organisations.ts`.
- **A rename** reaches the organisation, its series, and its competitions that aren't closed. The site admin must choose whether the closed ones get the new name too or keep the old, also when there are none, since one can be closed meanwhile. A kår with the same name or number is never touched: what the organisation owns is found by kind and `organisation.id`. Archived and suspended competitions are included.
- **Live screens and public pages** learn of it as of other changes: each competition that gets the new name has a row in its change feed.
- **A competition that kept the old name** keeps it when its settings are saved, and also if it is opened again. The site admin can save the present name once more to give it to everything that has another one.
- **At the same time:** the rename goes through `inOwnedByOrganisation` (02 §19), and nothing ends up with the old name by mistake. Whatever is created, copied or chosen for the organisation meanwhile either comes after the rename and reads the new name, or came before it and is renamed too. In the second case the rename starts again, to lock that as well. After five tries it answers 503, and nothing is changed. What is locked, and in which order, is said at the top of `inCompetition.ts`.
- **A competition that is closed meanwhile** counts as what it is when the rename has it locked.
- **The number** is checked as when the organisation is added. It changes nothing else, since the identity is `organisation.id`. Whoever gives an organisation a number, new or corrected, takes that number's advisory lock (`orgNoLockKey`) last, so the second of two gets the answer that it is taken. A refused number is neither stored nor logged.
- **A stopped organisation** (`organisation.stopped_at`) can't be chosen for a new competition or series, in the settings of a competition that it doesn't own, or by a site admin for the owners. Nothing changes in what it already owns: settings are saved with it kept, by organisers too, its name is shown, and older years can be imported to its series. Next year's competition asks for another (05 §3). If the organisation is opened after that form was loaded, what the person chose there still counts; if the form has to be corrected first, it comes back and says that the organisation is open again. A choice that the form didn't ask for is ignored, and so is any choice when a kår owns the competition it is made from. It can be renamed and corrected, and its representatives changed, as before. When it is opened again they can choose it at once.
- **A stop at the same time as something is saved:** it takes the organisation's row `FOR UPDATE`, which every choice and copy holds `FOR SHARE`. So either the competition is saved first and keeps the organisation, or whoever saves is refused, with what they typed kept. The text says that the organisation is stopped only to somebody who represents it, to somebody who makes next year's from a competition that it owns, and to a site admin who chooses it for owners of whom one represents it. Next year's may hold two organisations' rows, both shared. A stop, a rename or a corrected number holds one organisation and never waits for a second, so they can't wait for each other in a circle.
- **Stopping what is already stopped,** or opening what is open, is refused and not logged.


## 11. Security review 2026-10-27 (before v0.1.0)

A read-only review of the whole branch against this document. Fixed in the same PR, each with a test:

| Finding | Fix |
|---|---|
| "Skapa ny kod" did not cut off phones that had already joined; no way to disconnect one phone | A device whose invite is revoked is *superseded*: no snapshot (401 `grant_revoked`), its commands go to quarantine. HQ sees every phone per station (also those on an old code) and can "Koppla från" one. `field.e2e.ts` test 7. |
| Quarantine skipped the station/patrol scope checks; start & finish could send station scores; quarantine could be flooded | Scope is checked first for every command (out of scope = rejected, never quarantined); start & finish never record scores; ≤ 200 open quarantined reports per device; `writeScore`/`voidScore` refuse a patrol or item of another competition. `verify.test.ts`. |
| Expiry and clock judged only by the phone's own `clientNow` | Also by server time; commands dated before the phone joined are quarantined; `deviceSeq`/`baseVersion` bounded. |
| Rate limits keyed on Traefik's address (one client could block everyone) | `ADDRESS_HEADER=X-Forwarded-For`, `XFF_DEPTH=1` in `compose.prod.yaml` (verified: Traefik replaces a forged header). Per-client limits on joining (redeem 300/10 min and invite page 600/10 min: a camp may share one address; ≤ 25 phones per invite) and patrol passes (120/10 min). |
| Open redirect after login (`/login?next=/%09/evil.example`) | `safeNext` refuses control characters and backslashes and requires the same origin. `safeNext.test.ts`. |
| Login without a real member number could merge accounts | Refused unless the member number is digits (`userFromClaims`). |
| Developer login only behind a runtime variable | Off whenever `ORIGIN` is https; the server refuses to start with `DEV_LOGIN=1` and an https origin; `scripts/deploy.sh` refuses `DEV_LOGIN=1` and the example DB password. |
| No Content-Security-Policy | `kit.csp` in `vite.config.ts` (nonces for SvelteKit's scripts, `wasm-unsafe-eval` for the QR scanner, `frame-ancestors 'none'`, `base-uri 'none'`, `object-src 'none'`). No violations on public, admin or field pages. |
| Public live-results stream: unlimited connections, one computation per connection | ≤ 50 streams per client address (mobile CGNAT, camp Wi-Fi), 4000 in total; results computed once per change (single flight). |
| Invite secrets and follow links encrypted with a key derived from the same database row | Key also derived from the server's signing key (`#lib/server/dataKey.ts`): a dump or backup alone yields no working link. Rotating `GRANT_SIGNING_KEY` means organisers create new codes. |
| Drafts readable on `/r`, `/r/…/statistik` and the live stream | 404 unless the visitor is a member. |
| CSV formula guard missed tab/CR | Also neutralised. |
| Sessions 14 days | 7 days (absolute). |
| Traefik had the raw Docker socket; actions pinned by tag; `ORIGIN` not tied to `DOMAIN` | Read-only socket proxy (containers only, no POST, internal network; verified); all actions pinned by commit SHA; `ORIGIN=https://${DOMAIN}` in the prod overlay. |

**Known gaps, accepted for v0.1** (tracked for later):
- No idle timeout and no ScoutID end-session on logout (§2.2, §2.5): needs a session column and the issuer's end-session endpoint.
- The command hash chain (`prev`) is not verified (§3.3); idempotency, signatures and per-device order are.
- The `hq` role is granted nowhere yet, but where it exists it may edit patrols, payments, results and messages: narrow it when hq invites are built.
- Series rights follow any edition's owners/organisers even after removal from `series_member`.
- Import and registration refuse personnummer-shaped values, not plain birth dates (§6.3).
- Local backups in the `backups` volume are not encrypted (§7.10): encrypt the offsite copies (restic does).

### 11.1 Security re-review 2026-11-01 (after the refactors)

The changes since the security fixes (`43abe44..`) were re-reviewed: every write path still has its own guard (the layout's `readOnly` never protected writes; actions run before layout loads), scoping, signing and crypto are unchanged. Fixed:

| Finding | Fix |
|---|---|
| A disconnected phone looping in parallel could hold both per-competition sync slots, so every other phone got 503 (performance-review regression) | One sync at a time per device; 4 per competition for working phones; disconnected, superseded and expired phones (quarantine only) share one separate slot. |
| Public stream limit per address raised to 200 (about 20 addresses could take all 4000) | 50 per address. |
| Invite page (`/j/<secret>`) had no rate limit | 600/10 min per address (cheap guard; guessing 128-bit secrets was never feasible). |
| `handleError` logged a failed query's message, which lists its parameters (names, phones) | `lib/server/errorLog.ts`: a fixed set of fields (§6.5, tested). |
| (Pre-existing) "Skapa nästa år" worked from a suspended competition | `requireNextEditionSource` refuses suspended competitions (423). |

CI now also scans for secrets (gitleaks, full history), personal data (`scripts/check-personal-data.ts`) and vulnerable production dependencies (`npm audit`, high/critical), see §7.6.


## 12. Privacy review 2026-10-27 (before v0.1.0)

Fixed in the same PR:

| Finding | Fix |
|---|---|
| Birth dates, ages and health notes in the import's free-text member column were stored ("Elsa Ek 2012-05-03", "(12 år)", "nötallergi") | `parseMembers` removes every date/age shape and keeps only name + a plain kår; anything else after the name is dropped and the row is marked uncertain. The server refuses any digit in member fields. Tests with each shape. |
| Sensitive Scoutnet columns (specialkost, ålder, övrigt, särskilda behov, foto, vårdnadshavare/förälder) could be mapped | Deny-list matches anywhere in the column name. |
| Personal data stayed on volunteers' phones for ever (desk phones: every contact phone) | Phones forget the competition when the server says the permission is gone (unsent reports kept for a re-join), a week after the permission expired, or with "Ta bort tävlingen från telefonen" in the log. |
| Texts promised more than the code does ("syns bara för arrangören", "utan personuppgifter", backups "borta överallt") | Rewritten to what is true; hints added for patrol names, images, notes and the volunteer's name (first name is enough). |
| Expired sessions kept for ever; ScoutID `phone` scope requested but unused | Expired sessions deleted at every login; `app_user.last_login_at` instead; `phone` scope dropped. |

**Decided by the owner (2026-10-27) and built:**
1. **Privacy notice** `/personuppgifter` (`?t=<slug>` names the competition and its [owning organisation](../../GLOSSARY.md#people-and-roles)): that organisation is controller, the operator is processor (`OPERATOR_NAME`/`OPERATOR_EMAIL`, required by `scripts/deploy.sh` in production). Linked at registration, joining, login and import. The legal basis wording ("berättigat intresse") should be confirmed by the operator.
2. **Retention stays manual** (replaced 2026-12-29 by automatic removal after 90 days, not built yet, [ADR-0011](../adr/0011-personal-data-removed-after-90-days.md)), with follow-up: owners keep the reminder on the overview; site admins get "Personuppgifter kvar", editions that ended more than 30 days ago and still hold personal data, by the same check as the reminder (`personalDataOverdue`).
3. **Export**: owners download `/admin/<slug>/personuppgifter.json` (everything about people that removal would remove, worked out from the same list, 05 §4: patrols with contacts and members, station contacts, volunteers, their reports and comments, messages, notes and names in the history, organisers; never link tokens or keys); each export is audited, in the transaction that checks who asks and reads the data. Erasing a person = removing the member or patrol, and then deleting it permanently (05 §4).
4. **Offsite backups**: `offsite-backup` (restic 0.19.1) in `compose.prod.yaml`, encrypted to an S3-compatible bucket, 14 daily + 8 weekly, pruned each run. Required variables: `RESTIC_REPOSITORY`, `RESTIC_PASSWORD` (+ keys).

**Still open:** organiser e-mail from ScoutID (kept: site admins can contact owners); patrol contacts' phones on start/finish phones and printed start lists (kept: needed to call a patrol out on the course).

