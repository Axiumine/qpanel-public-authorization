# qpanel-public-authorization: traps

The details that `CLAUDE.md` leaves out, grouped by task. Open only the section the task needs; `CLAUDE.md` says which one.

- [Layout](#layout)
- [Secrets, logging and error reporting](#secrets-logging-and-error-reporting)
- [Resolvers and errors](#resolvers-and-errors)
- [Login, setup and email change](#login-setup-and-email-change)
- [Rules that belong to qpanel-common](#rules-that-belong-to-qpanel-common)
- [Startup and environment](#startup-and-environment)
- [Running the tests](#running-the-tests)
- [Mutation gate](#mutation-gate)
- [CI, gates and dependencies](#ci-gates-and-dependencies)

## Layout

The reference project is the blueprint's public authorization service; when this file and `CLAUDE.md` are silent, do what it does.

```
src/index.mts            process wiring only (env files, signals): covered and mutated through test/unit/index.test.mts
src/start.mts            composition root: config, Redis, pool, Keygrip keys, server, listen, stop
src/app.mts              Koa + Apollo: error handler, body parser, POST-only endpoint, /health
src/config.mts           the environment, read once; messages name a variable, never a value
src/env.mts              the env-file loader (workspace shared file, then the repo's own), never overriding an exported value
src/redis.mts            koa-utils' Redis client, imported dynamically after the env files are loaded
src/deps.mts             what every resolver gets: db, redis, keyspace, Keygrip
src/graphQLPublic/       context, schema, queries/, mutations/, types/ (one file per field, wrapped by `resolver()`)
src/lib/                 plain functions with no GraphQL in them: admin/, auth/, audit/, graphql/, http/, log
test/unit/               no datastore
test/integration/        the real server on an ephemeral port, the real `qpanel_test` database and the real Redis cluster
test/support/            env, redis (prefix + tracked cleanup), db (admin lock), server helpers
scripts/                 the coverage audit, and the mutation gate's infrastructure check (`mutation-infra*.mjs`)
```

- **`.mts` sources import each other with `.mts` specifiers** (`rewriteRelativeImportExtensions`); `yarn build` compiles `src/` to
  `dist/*.mjs`. `yarn typecheck` (`tsconfig.test.json`) is the one that reads `test/` and the vitest configs.

## Secrets, logging and error reporting

⚠️ **No secret in a log, an error, a GraphQL response or a test name.** Passwords, tokens, cookies, hashes, the KEK and connection strings
never appear in a message. `describeError` prints a name and a message only for an `Error`; anything else becomes a fixed sentence. The one
plaintext the service ever prints is the setup token, once, through `Output.print` (`src/start.mts`). Semgrep (`semgrep/custom.yml`) checks it.

⚠️ **Sentry gets no error text, and a process error is one line.** `logError` (`src/lib/log.mts`) is the report point;
`src/lib/observability.mts` starts Sentry (only with a `DSN`), where `withholdText` of qpanel-common removes every text, the request
and the user before its scrubber, every transaction is dropped and no session is sent: `withoutSessionIntegrations` takes out the
process session, so `integrations` must stay a function (a test reads the envelope types). Uncaught errors belong to `watchUncaught`, installed first in
`index.mts`: one line with name and code, events flushed, exit 1. The SDK's rejection mode stays `'none'`, and Apollo keeps
`stopOnTerminationSignals: false`.

## Resolvers and errors

- **Errors**: use the `throw*` helpers of `@axiumine/koa-utils` (`graphQL/throw/*`) inside a resolver written with `resolver()`
  (`src/lib/graphql/resolver.mts`). A `GraphQLError` passes through; anything else is logged and becomes a plain 500.
- **Apollo status**: a resolver error whose field is non-null leaves no data, and Apollo then uses `extensions.http.status` of the error.

## Login, setup and email change

⚠️ **`confirmEmailChange` consumes its token last.** The order is the rate limit; then one transaction (`changeAdminEmail`): the lookup
(`readEmailChangeToken`, which does not consume and locks the `email_change` row), the `admin` row, its `email_changed` audit event;
then `revokeAllSessions`, and only then `deleteEmailChangeToken`: a failure after the row changed leaves the link valid, so a second
click finishes the change. Do not move the delete up or into the transaction. Lock the pending change before the `admin` row. Every
refusal (unknown, used, replaced, expired, empty, a new address outside `normalizeEmail`'s form, no admin row, a password changed
since the request, an admin address that is neither the old nor the new one) is the one `400` "This link is invalid or has expired.";
never say which. A new address that `normalizeEmail` would change is refused on purpose: written to `admin.email` it could never match a
login, and the only admin would be locked out. The pending change is in PostgreSQL because whoever can write to Redis could invent one.

⚠️ **Login reads the admin row again once the session is stored** (`issueSession`'s `confirm`) and ends the session if the email or hash
changed. Do not drop it.

- **Password hashes**: `createPasswordHasher()` makes the bcrypt hasher (14 rounds, `dummyHash` for the unknown-email comparison, made
  per process: no bcrypt hash is written in `src`, which semgrep's secrets pack would flag). Tests build 4-round hashers; the one written hash,
  in `test/unit/password.test.mts`, is a 1.x known answer and is never regenerated.

## Rules that belong to qpanel-common

⚠️ **Keygrip algorithm.** The Koa app signs and verifies cookies with `new Keygrip(keys, KEYGRIP_ALGORITHM)`, the constant of
`@axiumine/qpanel-common/session/keygrip` (`'sha512'`), so the four services cannot disagree. Never spell the algorithm here.
`test/support/cookies.mts` keeps the literal on purpose: it is the independent check that the cookie verifies the way the siblings do.

⚠️ **The email and password rules and the `email-confirm` limit are qpanel-common's** (0.3.0: `auth/credentials`, `RATE_LIMITS.emailConfirm`), shared with the
resource service and the SPA. Never copy them back here: a change to a rule or a sentence is a release of qpanel-common and a range bump in every consumer.

⚠️ **One `Keygrip` for the life of the service.** `keygrip` keeps a reference to the array it is given, and
`createKeygripRing` of qpanel-common replaces its content when `watchKeygrip` hands over a new key set. Never copy that array or build a
second `Keygrip`: a rotation would stop reaching the cookies. A key younger than `KEYGRIP_SIGN_DELAY_MS` verifies and does not
sign, and the watch does not call again when the delay ends: the timer of the ring does.

## Startup and environment

⚠️ **koa-utils builds its Redis client when its module is first evaluated, from `process.env`.** That is why `src/redis.mts` imports it
dynamically, after `index.mts` has loaded the env files. One service per process: the client is a module singleton, and `start()` closes it
when the service stops (the boot test starts and stops several in a row, which works).

- **Env variables are `PORT`, `HOST`, `NODE_ENV`, `TRUST_PROXY` and the shared keys** (`env.example`). `DSN` (optional) turns Sentry on.
- **A linked worktree borrows the main working tree's env file for the hooks and the tests** (parent ADR-029;
  `.githooks/env-file.sh`, `test/support/borrowedEnv.mts`). Running the service by hand is not covered: it reads only the files at and above the checkout.

## Running the tests

⚠️ **Never connect to a datastore except as the app role and the `qpanel_dev` Redis user, and never run DDL.** The integration tests use
`DATABASE_URL_TEST` (checked: `qpanel_test` as `qpanel_test_app`) and Redis as `qpanel_dev` under `qpanel_dev:test:<run id>:` (checked in
`test/support/redis.mts`). The schema of `qpanel_test` is made by `qpanel-db-setup` (`yarn migrate:up --test` there), and ⚠️ its own test
suite resets that schema: run the migrations again if `qpanel.admin` does not exist.

⚠️ **The `admin` table is a singleton shared by every test of every process.** A test that reads or writes it uses `useEmptyAdminTable`
(`test/support/db.mts`): a PostgreSQL advisory lock for the whole test, the table emptied before and after. The `audit_event` table is
append-only for the app role, so a test never cleans it: it finds its own rows by a unique `User-Agent` it sends.

⚠️ **graphql must be one copy.** Under vitest, Vite and Node would resolve `graphql` to two files and Apollo would refuse the schema
("another module or realm"). `vitest.config.mts` and `vitest.mutation.config.mts` alias the bare name to the file Node picks. A new
test config needs the same alias.

## Mutation gate

⚠️ **A mutation score is only as good as the datastores under it** (README, "Mutation gate"). A test that fails because PostgreSQL
refused a connection or cancelled a statement counts as a kill: one worker per core on a many-core machine made 174 of 483 kills and errors
of one run exactly that, and the score read 100. `stryker.config.mjs` bounds the workers by the app role's 40 connections (see the file for the
worker count for a local run and for CI): redo the arithmetic when a pool grows or a test opens one more, and never raise the number because "it
still scores 100". `scripts/mutation-infra-check.mjs` fails the gate on such a death: never delete a pattern from
`scripts/mutation-infra.mjs` to get a push through. The admin lock's connection alone has `statement_timeout = 0`; a hook that
waits for the lock needs a timeout longer than the lock's own.

⚠️ **Survivors and thresholds.** Reproduce a survivor by applying the mutant to the source by hand and running `yarn test`. Never lower a
threshold in `vitest.config.mts` or `stryker.config.mjs`; never write `ignoreStatic`; never exclude a file in `stryker.config.mjs`. A mutant
no test can tell apart gets a `// Stryker disable next-line` with the argument beside it, or better, code restructured so it does not exist.

## CI, gates and dependencies

- **`@as-integrations/koa` 3.0.0 still names Apollo Server 5 as its peer**, so `yarn install` warns. It runs on Apollo Server 6 and
  the HTTP tests cover it; do not pin Apollo back for the warning.
- **CI builds the real schema** (README, "CI"): `gates.yml` starts PostgreSQL 18.7 and a three-master Redis cluster, runs `sql/bootstrap.sql` of the
  devDependency `@axiumine/qpanel-db-setup` with throwaway passwords, then `yarn qpanel-db-setup migrate up --test`, and runs `yarn test:cov`
  (on a pull request) and `yarn test:mutation` (on a `v*` tag) in full. There is no `test:unit`, no `test:mutation:ci` and no hand copy of the schema: never add one back.
  A new migration reaches CI by a release of qpanel-db-setup and a range bump here (Dependabot ignores the package). `gates.yml` is not
  byte-identical to the other packages' one; its Redis steps are qpanel-common's, so change them in step by hand.
- **semgrep is native, trivy needs a writable cache**: if `~/.cache/trivy/db` is owned by root, run it with `TRIVY_CACHE_DIR` elsewhere.
