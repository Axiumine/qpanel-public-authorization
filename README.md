# qpanel-public-authorization

[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/Axiumine/qpanel-public-authorization/badge)](https://scorecard.dev/viewer/?uri=github.com/Axiumine/qpanel-public-authorization)
[![OpenSSF Best Practices of qPanel](https://www.bestpractices.dev/projects/17444/badge)](https://www.bestpractices.dev/projects/17444)

qPanel's front door: the one GraphQL service that needs no session. It tells the SPA whether the instance has an admin yet, runs
the first-run setup, logs the admin in and confirms an email change. Koa 3 + Apollo Server 6, port **4141**, endpoint `POST /public-authorization`.
Part of the [qPanel workspace](../../README.md); the architecture and the auth model are in its `docs/`.

## What it serves

| Where | What |
|---|---|
| `POST /public-authorization` | the GraphQL API below. `GET`, `PUT`, `DELETE`, `PATCH` answer 405 with `Allow: POST` |
| `GET /health` | `{ "status": "OK", "timestamp": "<ISO time>" }`, no datastore touched: it says the process is up |

GraphQL is POST-only, with Apollo's `csrfPrevention` on: a request must carry a content type that forces a CORS preflight
(`application/json` does). There are no CSRF tokens (the refresh cookie is `SameSite=Strict`). Introspection and schema hints in errors
are on only when `NODE_ENV` is `development` or `test`. An operation has **one root field** (an alias would run a login, a query or a bcrypt again) and at most 100 selections.

| Operation | Public | What |
|---|---|---|
| `setupStatus { adminExists }` | yes | whether the singleton `admin` row exists: the SPA shows the setup form until it does |
| `setupAdmin(email, password, setupToken) { accessToken }` | yes | first-run setup: creates the one admin and logs it in. See below |
| `loginAdmin(email, password, rememberMe) { accessToken }` | yes | logs the admin in. See below |
| `confirmEmailChange(token)` | yes | confirms a pending email change from the mailed link. See below |

## First run: the setup token and `setupAdmin`

While the `admin` table is empty, the service mints a **setup token** at every boot (ADR-008): 32 random bytes, base64url, stored in Redis
as its SHA-256 for 7 days and printed **once** to the service's stdout, in a banner, right after the `Serving ...` line. A restart
replaces it, so only the last token printed works. It is never logged anywhere else. Once the admin exists the service prints nothing
and deletes whatever token is left.

`setupAdmin(email, password, setupToken)` checks, in this order and stopping at the first failure:

| Check | Answer |
|---|---|
| the caller's address is under the `setup` limit (10 attempts an hour, counted first) | `429 Too Many Requests` |
| the `admin` table is still empty | `409`, "The admin account already exists." |
| `setupToken` is the one issued | `403 Forbidden` (nothing is said about the other inputs before the token is right) |
| `email` is an address | `400`, "Enter a valid email address." |
| `password` follows the policy below | `400`, the first rule it breaks |

Then it hashes the password (bcrypt, 14 rounds), inserts the singleton row and the `admin_setup` audit event in **one transaction** (a
request that lost a race fails on the primary key and answers `409`), deletes the token, and logs the admin in: the payload carries the
access token and the refresh token goes into the cookie, as for a login (ADR-008). A rejected attempt does not consume the token.

**Password policy** (the admin's, checked at setup by `checkPassword` of `@axiumine/qpanel-common/auth/credentials`, the one copy the resource service and the SPA share): at least 12
characters, at most 72 bytes of UTF-8 (bcrypt reads no further), at least three of the four classes (lower-case letters, upper-case
letters, digits, anything else), and it must not contain the name part of the email address (when that has four or more
characters). The email is stored trimmed and lower-case.

## Login

`loginAdmin(email, password, rememberMe = false)`:

1. **Rate limits**, counted before the password is looked at (a refused caller costs two Redis increments and no bcrypt): 20 attempts
   per client address in 15 minutes (`loginIp`) and 50 per email in an hour (`loginEmail`, the address trimmed and lower-cased; high
   on purpose, so a stranger who knows the admin's email cannot lock it out). Successes count too. Over a limit: `429`, no audit event.
2. **One bcrypt comparison, always.** The email is looked up (only if it is an address at all) and the password is compared against the
   admin's hash, or against the hasher's `dummyHash` (a real hash of 32 random bytes nobody kept, made at boot with the same cost as every other hash) when the email is not the admin's, so an
   unknown email takes as long as a wrong password.
3. **One answer for every failure**: `401` with "Invalid email or password.", never saying whether the email exists. It is audited as
   `login_failed`.
4. On success the audit event `login_succeeded` is written first, then the session is opened (below). A failing audit write stops the
   login: no audit row, no session.
5. **The row is read again once the session is stored**, before either token leaves the server. A password or email change that committed
   after step 2, and ended every session before this one existed, would otherwise leave it alive. If the row no longer holds the email and
   the password hash of step 2, the session is ended (`logoutSession`), the attempt is audited as `login_failed` (reason
   `credentials_changed`, after the `login_succeeded` of step 4) and the answer is the `401` of step 3. A failure of this read ends the
   session too, and answers `500`.

`rememberMe: true` (the boolean, nothing else) makes the session last 30 days instead of 1, counted from this login and never extended.
The refresh cookie's `maxAge` is the same span (`src/lib/auth/setRefreshCookie.mts` overrides koa-utils' fixed 90 days).

## The session a setup or a login opens

The payload is `{ accessToken }`, a bare uuid: the SPA keeps it in memory and sends `Authorization: Bearer access:<accessToken>`. The
refresh token is not in the payload: it is the `refresh_token` cookie (a bare uuid) with its `refresh_token.sig`, signed with the
Keygrip keys, `HttpOnly`, `SameSite=Strict`, `Path=/`; `Secure` is added by nginx. The session behind them is made by
`qpanel-common` (`createSession`): an access token of 30 to 90 minutes, a refresh session capped at 1 day, never extended.

## Confirming an email change

`confirmEmailChange(token): Boolean!` finishes what the resource service's `requestEmailChange` started (ADR-009): that one checked the
admin's password, stored the change in PostgreSQL (the `email_change` table: the SHA-256 of a random token, the new address, the
address and `password_changed_at` and `updated_at` of the `admin` row at that moment, for 24 hours), and mailed the link to the new
address. There is one pending change at most: a newer request replaces it. The token is the only credential here, so the operation
is public. In this order:

1. **Rate limit**, counted first: 20 attempts per client address in an hour (`RATE_LIMITS.emailConfirm` of `qpanel-common`, bucket `email-confirm`).
   Over it: `429`, nothing else is looked at, no audit event.
2. **The change**, in one transaction: the pending change is read and locked (`readEmailChangeToken`, which does not consume it), the
   `admin` row is locked, its `email` becomes the new address and the `email_changed` audit event is written, so the row and its trail
   commit together. An unknown, used, replaced, expired or empty token is refused, and so is a new address that is not in the
   `admin` table's normal form (trimmed, lower-case, one `@`: a login by it would never match, and the admin would be locked out).
   The change applies only while `password_changed_at` is the one the request was made with and the row is as it was (`updated_at`)
   with the old address, or already has the new one (step 3 failed and the link is opened again). Every refusal is one answer:
   `400`, "This link is invalid or has expired.", and nothing changes.
3. **Every session of the admin ends** (`revokeAllSessions`), the caller's included.
4. **The pending change is deleted**, last, and the answer is `true`.

⚠️ The pending change goes after the sessions, not in the transaction of the row: a failure once the row has changed (a Redis timeout
while the sessions end, a plain `500`) leaves the link valid, so opening it again finishes the job. The change is idempotent: the
second run writes no second `email_changed` row. Nothing in Redis takes part in the pending change.

## Audit trail

The service appends to `audit_event`: it can insert and read, never update or delete.

| Action | When | `entity_type` / `entity_id` | `detail` |
|---|---|---|---|
| `admin_setup` | `setupAdmin` created the admin | `admin` / `1` | none |
| `login_succeeded` | `loginAdmin` opened a session | `admin` / `1` | `{ "rememberMe": boolean }` |
| `login_failed` | `loginAdmin` refused the credentials, or they changed while it ran | `admin` / `1` for a wrong password and for changed credentials, none for an unknown email | `{ "reason": "wrong_password", "email": "<the admin's email>" }`, `{ "reason": "credentials_changed", "email": "<the email checked>" }` or `{ "reason": "unknown_email" }`: the email typed is stored only when it is the admin's |
| `email_changed` | `confirmEmailChange` gave the admin row its new address | `admin` / `1` | `{ "oldEmail": "<the address replaced>", "newEmail": "<the new one>" }` |

Every row carries the caller's address (`ip`) and `User-Agent` (cut at 512 characters). No row ever holds a password, a token or a hash. A request the rate limit refuses writes nothing: the append-only table must not be the cheapest way to fill the disk.

## Errors

`@axiumine/koa-utils`' error handler answers a failure outside GraphQL with `{ "message": "<standard name of the status>" }`
and nothing of what the error said (a malformed body is `400 Bad Request`, a body over 100 kB is `413 Payload Too Large`).
A failure inside a resolver is logged (one line, the error's name and message) and the client gets a plain `500 Internal Server
Error`: never a driver's message, which names hosts and constraints.

### Error reporting

With a `DSN`, every failure the service logs (a masked `500`, a failed boot, shutdown or cleanup, a PostgreSQL pool error, an error
nothing caught) is also sent to Sentry. A refusal (a `4xx`) is never sent. The options and the scrubber are qpanel-common's
(`observability/sentry`), and `src/lib/observability.mts` takes the text out of every error event first: **no exception message,
message, extra, breadcrumb, request, user or transaction leaves the service**, only the class of the error, the stack frames and the
runtime. The service adds no tag, extra or request data. koa-utils' Redis client reports its own connection errors through the same
SDK, so they lose their text too. `NODE_ENV` is the Sentry environment. A process about to exit waits at most 2 s for the events
still held. Without a `DSN`, Sentry is not started and nothing is sent.

An error nothing caught (a rejection or an exception) ends the process with exit 1, with a `DSN` or without: one line, `Uncaught error:`
with its name and code, never its message or stack, then the flush. `watchUncaught` does it, and the SDK's own handlers print nothing.

## Environment

The service reads its configuration from the process environment. For local runs it also loads the workspace's shared env file and the
repo's own `.env`, found by walking up from the working directory, and never overrides a variable that is already exported.

| Variable | Needed | Meaning |
|---|---|---|
| `PORT` | yes | port to listen on (4141); `0` asks the system for a free one |
| `HOST` | no | address to listen on, `127.0.0.1` by default: nginx, on the same host, reaches it |
| `NODE_ENV` | no | introspection and schema hints are on only for `development` and `test`; any other value, or none, turns them off |
| `TRUST_PROXY` | no | `1` behind nginx: the client address is the last `X-Forwarded-For` entry. `0` or unset otherwise |
| `DATABASE_URL` | yes | PostgreSQL as `qpanel_<env>_app` (data access, no DDL) |
| `REDIS_IS_CLUSTER` | yes | must be `1`: qPanel talks to a Redis cluster only |
| `REDIS_DB1_HOST`, `REDIS_DB1_PORT`, `REDIS_DB2_*`, `REDIS_DB3_*` | yes | the three root nodes |
| `REDIS_USERNAME`, `REDIS_PASSWORD` | yes | the environment's ACL user (`qpanel_dev`, `qpanel_staging`, `qpanel_prod`) |
| `REDIS_KEY` | yes | the key prefix, the user plus a colon (`qpanel_dev:`) |
| `KEYGRIP_KEK` | yes | base64 of the 32-byte key that wraps the cookie-signing keys in Redis |
| `SESSION_SIGNING_KEY` | yes | base64 of 32 random bytes: signs every session this service creates at login (ADR-053). A secret held by this service and the refresh service only |
| `SESSION_VERIFY_KEY` | no | the public key of that signing key; when set and wrong, the service refuses to start (the resource and logout services need it) |
| `DSN` | no | the Sentry DSN (see "Error reporting"); empty or absent, Sentry is not started |

A missing or malformed variable stops the boot with a message that names it and never quotes a value.

### Infisical

With the `INFISICAL_*` settings of the workspace's `env.shared.example`, `src/index.mts` then fills every variable above
that is still unset, `NODE_ENV` excepted, from the folders `/shared` and `/qpanel-public-authorization` of the Infisical
project (`INFISICAL_SECRET_PATHS` names others). What is already set wins, nothing else those folders hold reaches the
process, and a load that fails stops the boot (`src/infisical.mts`, parent ADR-040).

The hooks and the tests never ask Infisical: they read the shell and the env files alone (the test settings,
`DATABASE_URL_TEST`, `REDIS_*`). CI has no `INFISICAL_*` setting and never asks.

## Run

```
yarn install
yarn dev        # node --watch src/index.mts
yarn build && yarn start
```

At boot the service connects to Redis and PostgreSQL, reads the Keygrip signing keys from `<REDIS_KEY>keygrip` and unwraps them with
`KEYGRIP_KEK` (it refuses to start if it cannot: it would sign cookies its siblings cannot verify), then listens and prints
`Serving http://<host>:<port>/public-authorization (Keygrip key set version <n>).`. `SIGTERM` and `SIGINT` drain the HTTP server, then
close the PostgreSQL pool and Redis. The Keygrip key set is seeded and rotated with `yarn keygrip` in `qpanel-db-setup`.

A rotation needs no restart. The service reads the record again every 10 seconds (`KEYGRIP_POLL_MS`) and starts to sign with a new
key 60 seconds after it was created (`KEYGRIP_SIGN_DELAY_MS`), when every service that verifies cookies has it. A read that fails
is logged and keeps the last keys. `yarn keygrip status` in `qpanel-db-setup` lists the version each service holds. A new
`KEYGRIP_KEK` still needs a restart.

## Checks

| Command | What |
|---|---|
| `yarn lint:check`, `yarn typecheck` | ESLint + Prettier, and `tsc` over `src/` and `test/` |
| `yarn test`, `yarn test:cov` | the unit tests (no datastore) and the integration suite: the real server on an ephemeral port, the `qpanel_test` database as `qpanel_test_app`, the Redis cluster as `qpanel_dev` under `qpanel_dev:test:<run id>:`. `test:cov` gates 100% on all four metrics |
| `yarn test:mutation` | Stryker over the unit and integration suites, break threshold 100, then the infrastructure check ("Mutation gate"; CI on a `v*` tag only) |
| `yarn semgrep:ci` | the vendored packs and `semgrep/custom.yml`, over `src/` |

Qodana runs once per release in CI (parent ADR-057); there is no local Qodana gate.

Mutation testing (`yarn test:mutation`) is run by CI on a `v*` tag only, never by hand. The integration suite needs the schema in
`qpanel_test`: apply it from `qpanel-db-setup` with `yarn migrate:up --test` (that repo's own tests reset it).

## Mutation gate

Stryker counts a mutant as killed when a covering test fails, for whatever reason. A database that refused a connection or
cancelled a statement therefore "kills" a mutant that no test looked at, and the score reads 100 over a hole. Three things keep
the score honest:

- **Few workers.** The app role may hold 40 connections (`sql/bootstrap.sql` of `qpanel-db-setup`), shared by every suite on the
  database. A worker can hold 8 (the test file's pool 2, the admin lock 1, a started service's pool 5). Spare: 16 on a
  workstation, for the other repositories' suites, and 8 on CI, whose database belongs to the job. That is **3 workers on a
  workstation**. On CI the database is the job's own: `gates.yml` raises the role's limit and the server's `max_connections` to 8
  connections a worker plus 8 spare for every core of the runner, and tells `stryker.config.mjs` (`MUTATION_ROLE_CONNECTION_LIMIT`):
  **one worker per core**. A machine short of cores gets fewer.
- **A lock wait is not a statement to cancel.** The role's `statement_timeout` is 15 s; the connection that waits for the admin
  lock, and only that one, sets it to 0. The wait is bounded by the test support (100 s), and its hook is given longer.
- **`scripts/mutation-infra-check.mjs`** runs after Stryker, on `reports/mutation/mutation.json`. It fails the gate when a killed
  or runtime-error mutant died of the infrastructure: too many connections or no slot left, a statement or lock timeout, a server
  starting or stopping, a connection lost or refused (PostgreSQL's messages in English and in Italian, Redis's and Node's), or an
  admin lock that never came. It prints counts and mutant locations, never a reason. When it fails, the score is void: free the
  datastores (is another mutation run on `qpanel_test`?) and run the gate again. A mutant that makes such an error **by itself**,
  on every run, is a real kill: give it a narrow exception in `scripts/mutation-infra.mjs`, tied to its file and mutator, with
  the argument beside it. Today there is none.

What the check cannot see: Stryker keeps the reason of the first failed test only, a datastore failure inside the server reaches
a test as a plain 500, and a mutant that timed out has no reason. The limit on workers is what prevents those.

## CI

The hooks run no test and no scan: `pre-commit` is the secret guard and lint of the staged files, `pre-push` lint and types.
Run `yarn test:cov` yourself before a push. `.github/workflows/gates.yml` runs on the owner's self-hosted runners with no secret:
semgrep, trivy, lint and typecheck on every pull request, on `main` and on a tag; `yarn test:cov` (100% on four metrics,
integration suite included) on a pull request alone (parent ADR-096); `yarn test:mutation` (score 100) on a `v*` tag only.
A Dependabot pull request runs its jobs on the CI runners outside the LAN (label `dependabot-ci`).

A change that only adds or edits Markdown runs no gate and no CodeQL analysis in CI, and lint alone in `pre-push` (workspace
ADR-085, `.githooks/docs-only.sh`). A `*.md` under `src/`, `test/`, `migrations/`, `sql/` or `redis/`, a new root `README*` or
`LICENSE*`, and anything in doubt runs every gate.

The integration suite needs the real schema and a Redis cluster, so the job starts both, throwaway, for its own length:

- **PostgreSQL 18.7** in a `docker run` container, started again if its host port does not bind (image pinned by digest; parent ADR-099). The schema is built from the public package
  `@axiumine/qpanel-db-setup`, a devDependency of this service (`^0.9.0`; no npm token anywhere): its `sql/bootstrap.sql` runs as the container's superuser with throwaway passwords, then
  `yarn qpanel-db-setup migrate up --test` applies every migration as `qpanel_test_migrator`. The tests connect as `qpanel_test_app`
  (`DATABASE_URL_TEST`). There is no hand copy of a table or a role in this repository. A new migration reaches CI after a release of
  `qpanel-db-setup` and a range bump here (Dependabot ignores the package, as it ignores `qpanel-common`).
- **Redis 8.10.3**, a three-master cluster in one `docker run` container (image pinned by digest, ports published on 127.0.0.1), and the `qpanel_dev`
  ACL user with the rules of `qpanel-db-setup`'s `redis/bootstrap-acl.sh`, so a multi-key command fails with `CROSSSLOT` in CI and not
  in production. The steps are `qpanel-common`'s; keep them in step by hand. The cluster is removed in an `always()` step.

Every password in the workflow is a throwaway one for datastores that live and die with the job. Locally, `yarn test:cov` runs
against the real `qpanel_test` database and the LAN Redis cluster.

## Security

Report a vulnerability in private: see [`SECURITY.md`](./SECURITY.md).

## License

AGPL-3.0-or-later (parent ADR-047): the full text is in [`LICENSE`](./LICENSE).
