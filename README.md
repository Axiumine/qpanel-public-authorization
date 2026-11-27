# qpanel-public-authorization

qPanel's front door: the one GraphQL service that needs no session. It tells the SPA whether the instance has an admin yet, runs
the first-run setup, and logs the admin in. Koa 3 + Apollo Server 5, port **4141**, endpoint `POST /public-authorization`.
Part of the [qPanel workspace](../../README.md); the architecture and the auth model are in its `docs/`.

## What it serves

| Where | What |
|---|---|
| `POST /public-authorization` | the GraphQL API below. `GET`, `PUT`, `DELETE`, `PATCH` answer 405 with `Allow: POST` |
| `GET /health` | `{ "status": "OK", "timestamp": "<ISO time>" }`, no datastore touched: it says the process is up |

GraphQL is POST-only, with Apollo's `csrfPrevention` on: a request must carry a content type that forces a CORS preflight
(`application/json` does). There are no CSRF tokens (the refresh cookie is `SameSite=Strict`). Introspection and schema hints in errors
are off when `NODE_ENV=production`.

| Operation | Public | What |
|---|---|---|
| `setupStatus { adminExists }` | yes | whether the singleton `admin` row exists: the SPA shows the setup form until it does |

## Errors

`@axiumine/koa-utils`' error handler answers a failure outside GraphQL with `{ "message": "<standard name of the status>" }`
and nothing of what the error said (a malformed body is `400 Bad Request`, a body over 100 kB is `413 Payload Too Large`).
A failure inside a resolver is logged (one line, the error's name and message) and the client gets a plain `500 Internal Server
Error`: never a driver's message, which names hosts and constraints.

## Environment

The service reads its configuration from the process environment. For local runs it also loads the workspace's shared env file and the
repo's own `.env`, found by walking up from the working directory, and never overrides a variable that is already exported.

| Variable | Needed | Meaning |
|---|---|---|
| `PORT` | yes | port to listen on (4141); `0` asks the system for a free one |
| `HOST` | no | address to listen on, `127.0.0.1` by default: nginx, on the same host, reaches it |
| `NODE_ENV` | no | `production` turns introspection and schema hints off |
| `TRUST_PROXY` | no | `1` behind nginx: the client address is the last `X-Forwarded-For` entry. `0` or unset otherwise |
| `DATABASE_URL` | yes | PostgreSQL as `qpanel_<env>_app` (data access, no DDL) |
| `REDIS_IS_CLUSTER` | yes | must be `1`: qPanel talks to a Redis cluster only |
| `REDIS_DB1_HOST`, `REDIS_DB1_PORT`, `REDIS_DB2_*`, `REDIS_DB3_*` | yes | the three root nodes |
| `REDIS_USERNAME`, `REDIS_PASSWORD` | yes | the environment's ACL user (`qpanel_dev`, `qpanel_staging`, `qpanel_prod`) |
| `REDIS_KEY` | yes | the key prefix, the user plus a colon (`qpanel_dev:`) |
| `KEYGRIP_KEK` | yes | base64 of the 32-byte key that wraps the cookie-signing keys in Redis |

A missing or malformed variable stops the boot with a message that names it and never quotes a value.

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

## Checks

| Command | What |
|---|---|
| `yarn lint:check`, `yarn typecheck` | ESLint + Prettier, and `tsc` over `src/` and `test/` |
| `yarn test:unit` | no datastore: always runs |
| `yarn test`, `yarn test:cov` | plus the integration suite: the real server on an ephemeral port, the `qpanel_test` database as `qpanel_test_app`, the Redis cluster as `qpanel_dev` under `qpanel_dev:test:<run id>:`. `test:cov` gates 100% on all four metrics |
| `yarn semgrep:ci` | the vendored packs and `semgrep/custom.yml`, over `src/` |
| `yarn qodana` | the Qodana gate (needs `QODANA_TOKEN` in `.env`) |

Mutation testing (`yarn test:mutation`) is run by `pre-push` and CI, never by hand. The integration suite needs the schema in
`qpanel_test`: apply it from `qpanel-db-setup` with `yarn migrate:up --test` (that repo's own tests reset it).
