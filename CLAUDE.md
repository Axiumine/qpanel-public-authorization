# qpanel-public-authorization

qPanel's front door: the GraphQL service (Koa 3 + Apollo Server 5, port **4141**, endpoint `/public-authorization`) that serves what
needs no session: whether the instance has an admin yet, the first-run setup, login, and the confirmation of an email change. Not published, not imported by anyone.
It is the template the other three services (4142, 4143, 4144) copy, so its layout is the conventional one.

**Read the parent first**: `../../CLAUDE.md` (workspace rules: stack, git flow, secrets, registry, CI, auth model). This file holds only
the traps of this repo. The reference project is the blueprint's public authorization service; when this file is silent, do what it does.

| Need | File |
|---|---|
| what it serves, env variables, how to run, the setup-token flow, audit actions | [`README.md`](./README.md) |
| tables and Redis keys it touches | parent `docs/data-model.md` |
| session helpers, rate limits, the one-shot tokens, the Keygrip key set | `@thedoctorweb_agency/qpanel-common` (its `README.md`) |

## Layout

```
src/index.mts            process wiring only (env files, signals): exempt from coverage and mutation
src/start.mts            composition root: config, Redis, pool, Keygrip keys, server, listen, stop
src/app.mts              Koa + Apollo: error handler, body parser, POST-only endpoint, /health
src/config.mts           the environment, read once; messages name a variable, never a value
src/env.mts              the env-file loader (workspace shared file, then the repo's own), never overriding an exported value
src/redis.mts            koa-utils' Redis client, imported dynamically after the env files are loaded
src/deps.mts             what every resolver gets: db, redis, keyspace, signing keys
src/graphQLPublic/       context, schema, queries/, mutations/, types/ (one file per field, wrapped by `resolver()`)
src/lib/                 plain functions with no GraphQL in them: admin/, auth/, audit/, graphql/, http/, log
test/unit/               no datastore
test/integration/        the real server on an ephemeral port, the real `qpanel_test` database and the real Redis cluster
test/support/            env, redis (prefix + tracked cleanup), db (admin lock), server helpers
scripts/                 the coverage audit, and the mutation gate's infrastructure check (`mutation-infra*.mjs`)
```

## Hard rules

⚠️ **Never run `yarn test:mutation` / `stryker` by hand.** `pre-push` and CI are its callers. Reproduce a survivor by applying the mutant
to the source by hand and running `yarn test`. Never lower a threshold in `vitest.config.mts` or `stryker.config.mjs`; never write
`ignoreStatic`; never exclude a file in `stryker.config.mjs`. A mutant no test can tell apart gets a `// Stryker disable next-line`
with the argument beside it, or better, code restructured so it does not exist.

⚠️ **A mutation score is only as good as the datastores under it** (README, "Mutation gate"). A test that fails because PostgreSQL
refused a connection or cancelled a statement counts as a kill: one worker per core on 32 cores made 174 of 483 kills and errors
of one run exactly that, and the score read 100. `stryker.config.mjs` bounds the workers by the app role's 40 connections (3 on a
workstation, 4 on CI): redo the arithmetic when a pool grows or a test opens one more, and never raise the number because "it
still scores 100". `scripts/mutation-infra-check.mjs` fails the gate on such a death: never delete a pattern from
`scripts/mutation-infra.mjs` to get a push through. The admin lock's connection alone has `statement_timeout = 0`; a hook that
waits for the lock needs a timeout longer than the lock's own.

⚠️ **Never connect to a datastore except as the app role and the `qpanel_dev` Redis user, and never run DDL.** The integration tests use
`DATABASE_URL_TEST` (checked: `qpanel_test` as `qpanel_test_app`) and Redis as `qpanel_dev` under `qpanel_dev:test:<run id>:` (checked in
`test/support/redis.mts`). The schema of `qpanel_test` is made by `qpanel-db-setup` (`yarn migrate:up --test` there), and ⚠️ its own test
suite resets that schema: run the migrations again if `qpanel.admin` does not exist.

⚠️ **No secret in a log, an error, a GraphQL response or a test name.** Passwords, tokens, cookies, hashes, the KEK and connection strings
never appear in a message. `describeError` prints a name and a message only for an `Error`; anything else becomes a fixed sentence. The one
plaintext the service ever prints is the setup token, once, through `Output.print` (`src/start.mts`). Semgrep (`semgrep/custom.yml`) checks it.

⚠️ **Sentry gets no error text, and a process error is one line.** `logError` (`src/lib/log.mts`) is the report point;
`src/lib/observability.mts` starts Sentry (only with a `DSN`), where `withholdText` removes every text, the request and the user before
qpanel-common's scrubber (`TODO(common)`) and every transaction is dropped. Uncaught errors belong to `watchUncaught`, installed first in
`index.mts`: one line with name and code, events flushed, exit 1. The SDK's rejection mode stays `'none'`, and Apollo keeps
`stopOnTerminationSignals: false`.

⚠️ **koa-utils builds its Redis client when its module is first evaluated, from `process.env`.** That is why `src/redis.mts` imports it
dynamically, after `index.mts` has loaded the env files. One service per process: the client is a module singleton, and `start()` closes it
when the service stops (the boot test starts and stops several in a row, which works).

⚠️ **graphql must be one copy.** Under vitest, Vite and Node would resolve `graphql` to two files and Apollo would refuse the schema
("another module or realm"). `vitest.config.mts` and `vitest.mutation.config.mts` alias the bare name to the file Node picks. A new
test config needs the same alias.

⚠️ **The `admin` table is a singleton shared by every test of every process.** A test that reads or writes it uses `useEmptyAdminTable`
(`test/support/db.mts`): a PostgreSQL advisory lock for the whole test, the table emptied before and after. The `audit_event` table is
append-only for the app role, so a test never cleans it: it finds its own rows by a unique `User-Agent` it sends.

⚠️ **Keygrip algorithm.** The Koa app signs and verifies cookies with `new Keygrip(keys, KEYGRIP_ALGORITHM)`, the constant of
`@thedoctorweb_agency/qpanel-common/session/keygrip` (`'sha512'`), so the four services cannot disagree. Never spell the algorithm here.
`test/support/cookies.mts` keeps the literal on purpose: it is the independent check that the cookie verifies the way the siblings do.

⚠️ **The email and password rules and the `email-confirm` limit are qpanel-common's** (0.3.0: `auth/credentials`, `RATE_LIMITS.emailConfirm`), shared with the
resource service and the SPA. Never copy them back here: a change to a rule or a sentence is a release of qpanel-common and a range bump in every consumer.

⚠️ **`confirmEmailChange` consumes its token last.** The order is the rate limit, the lookup (`readEmailChangeToken` does not consume),
the row plus its `email_changed` audit event in one transaction (`changeAdminEmail`), `revokeAllSessions`, and only then
`deleteEmailChangeToken`: a failure after the row changed leaves the link valid, so a second click finishes the change. Do not move the
delete up. Every refusal (unknown, used, expired, empty, a new address outside `normalizeEmail`'s form, no admin row, a password changed
since the request, an admin address that is neither the old nor the new one) is the one `400` "This link is invalid or has expired.";
never say which. A new address that `normalizeEmail` would change is refused on purpose: written to `admin.email` it could never match a
login, and the only admin would be locked out.

⚠️ **Login reads the admin row again once the session is stored** (`issueSession`'s `confirm`) and ends the session if the email or hash
changed. Do not drop it.

## Traps

- **`resolutions` pins `@graphql-tools/utils` to ^12.1.0**: `@apollo/server` 5.5.2 allows only `>=12.0.0 <12.0.2`, and 12.0.1 carries a HIGH
  advisory (CVE-2026-114604, trivy blocks the push). The Apollo suite passes on 12.1.0. Drop the pin once Apollo's range moves.
- **Password hashes**: `createPasswordHasher()` makes the bcrypt hasher (14 rounds, `dummyHash` for the unknown-email comparison, made
  per process: no bcrypt hash is written in the source, which semgrep's secrets pack would flag). Tests build 4-round hashers.
- **CI builds the real schema** (README, "CI"): `gates.yml` starts PostgreSQL 18.7 and a three-master Redis cluster, runs `sql/bootstrap.sql` of the
  devDependency `@thedoctorweb_agency/qpanel-db-setup` with throwaway passwords, then `yarn qpanel-db-setup migrate up --test`, and runs `yarn test:cov`
  and `yarn test:mutation` in full, as the hooks do. There is no `test:unit`, no `test:mutation:ci` and no hand copy of the schema: never add one back.
  A new migration reaches CI by a release of qpanel-db-setup and a range bump here (Dependabot ignores the package). `gates.yml` is not
  byte-identical to the other packages' one; its Redis steps are qpanel-common's, so change them in step by hand.
- **Errors**: use the `throw*` helpers of `@axiumine/koa-utils` (`graphQL/throw/*`) inside a resolver written with `resolver()`
  (`src/lib/graphql/resolver.mts`). A `GraphQLError` passes through; anything else is logged and becomes a plain 500.
- **Apollo status**: a resolver error whose field is non-null leaves no data, and Apollo then uses `extensions.http.status` of the error.
- **`.mts` sources import each other with `.mts` specifiers** (`rewriteRelativeImportExtensions`); `yarn build` compiles `src/` to
  `dist/*.mjs`. `yarn typecheck` (`tsconfig.test.json`) is the one that reads `test/` and the vitest configs.
- **Env variables are `PORT`, `HOST`, `NODE_ENV`, `TRUST_PROXY` and the shared keys** (`env.example`). `DSN` (optional) turns Sentry on.
- **The Qodana gate needs `QODANA_TOKEN` in this repo's `.env`** (see `env.example`). Without it `pre-commit` and `pre-push` block;
  `SKIP_QODANA=1` skips that gate only, and says so. Never read or print `.env`.
- **A linked worktree needs no env file of its own** (parent ADR-029): when it has no `.env`, the hooks, `qodana.sh` and the tests
  read the one of this repo's main working tree (`.githooks/env-file.sh`, `test/support/borrowedEnv.mts`). Nothing is copied, and a
  file in the worktree wins. Running the service by hand is not covered: it reads only the files at and above the checkout.
- **semgrep is native, trivy needs a writable cache**: if `~/.cache/trivy/db` is owned by root, run it with `TRIVY_CACHE_DIR` elsewhere.

## Version control

Parent rules apply: never commit on `main`, branch `git switch -c <type>/<slug>`, commit with `<type>(<scope>): <subject>` (AI commits
start with 🤖, no `Co-Authored-By` trailer), merge `--ff-only`, push `main` over HTTPS with `gh` as the credential helper, delete the
branch. Two spaces, no semicolons, single quotes, `printWidth` 129, `trailingComma` none; shell scripts and hooks stay tab-indented.
Everything is English. Node `^26.13.1`, Yarn 4.18.1.
