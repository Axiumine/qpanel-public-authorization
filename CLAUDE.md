# qpanel-public-authorization

qPanel's front door: a Koa 3 + Apollo Server 5 GraphQL service, port **4141**, endpoint `/public-authorization`. It serves what needs no session:
whether an admin exists, first-run setup, login, email-change confirmation. Not published, not imported by anyone; the template the other three services copy.

Workspace rules (git flow, secrets, gates, CI, auth model) are in `../../CLAUDE.md`; they are not repeated here.

## Always

- No secret and no error text in a log, an error, a GraphQL answer, Sentry or a test name; the setup token, printed once, is the only plaintext (docs/traps.md#secrets-logging-and-error-reporting).
- Write a resolver with `resolver()` and fail with koa-utils' `throw*` helpers; a refusal never says which check failed (docs/traps.md#resolvers-and-errors).
- `confirmEmailChange` consumes its token last, and login re-reads the admin row after storing the session: do not reorder or drop either (docs/traps.md#login-setup-and-email-change).
- Email and password rules, the `email-confirm` limit and the Keygrip algorithm are qpanel-common's: never copy or spell them here (docs/traps.md#rules-that-belong-to-qpanel-common).
- koa-utils' Redis client is built from `process.env` on first import: only `src/redis.mts` imports it, dynamically, after the env files load (docs/traps.md#startup-and-environment).
- Tests connect only as the app role and the `qpanel_dev` Redis user under `qpanel_dev:test:<run id>:`, never run DDL (docs/traps.md#running-the-tests).
- The `admin` table is a singleton shared by every test: use `useEmptyAdminTable`; `audit_event` is append-only, so never clean it (docs/traps.md#running-the-tests).

## Read before you

| You are about to | Read |
|---|---|
| change what it serves, an env variable, the setup-token flow or an audit action; run it | [`README.md`](./README.md) |
| find where code lives; add a file or an import | [`docs/traps.md`](./docs/traps.md#layout) |
| touch sessions, rate limits, one-shot tokens or Keygrip | `@thedoctorweb_agency/qpanel-common` `README.md` |
| touch tables or Redis keys | `../../docs/data-model.md` |
| write or change a test, or a test config | [`docs/traps.md`](./docs/traps.md#running-the-tests) |
| touch the mutation gate, a pool size or a test connection | [`docs/traps.md`](./docs/traps.md#mutation-gate), README "Mutation gate" |
| change a dependency, a pin, `gates.yml`, a hook or semgrep/trivy | [`docs/traps.md`](./docs/traps.md#ci-gates-and-dependencies), `../../docs/ci-and-hooks.md` |
| release, or change environments, secrets, auth, architecture or security | `../../docs/`: `packages-and-releases.md`, `environments.md`, `secrets-and-auth-rules.md`, `architecture.md`, `security.md` |
