import base from './stryker.config.mjs'

/**
 * The mutation gate a CI runner can run: the unit tests only, against the files that need neither PostgreSQL nor Redis to
 * be tested. `yarn test:mutation:ci` (the Gate 6 of `.github/workflows/gates.yml`).
 *
 * ⚠️ The break threshold is the base config's, 100, and it is not touched here. What is left out is the code that only the
 * integration suite can reach: the server, the boot, the resolvers and the functions they call that talk to the database or
 * to Redis. Those mutants are run by `yarn test:mutation` in the `pre-push` hook, against the real datastores, and a change
 * there is not pushed until all of them die. A new file is NOT left out by default: it is mutated here, and fails here until
 * a unit test kills its mutants, or until it is listed below with the reason that it needs a datastore.
 *
 * @type {import('@stryker-mutator/api/core').PartialStrykerOptions}
 */
export default {
  ...base,
  vitest: { configFile: 'vitest.mutation.ci.config.mts' },
  mutate: [
    ...base.mutate,
    // The Koa app and the boot: run against a real server, a real pool and a real cluster.
    '!src/app.mts',
    '!src/start.mts',
    '!src/redis.mts',
    '!src/graphQLPublic/context.mts',
    // The resolvers: each reads or writes PostgreSQL or Redis.
    '!src/graphQLPublic/schema/queries/setupStatus.mts',
    '!src/graphQLPublic/schema/mutations/setupAdmin.mts',
    '!src/graphQLPublic/schema/mutations/loginAdmin.mts',
    // The functions behind them.
    '!src/lib/admin/adminExists.mts',
    '!src/lib/admin/createAdmin.mts',
    '!src/lib/audit/writeAuditEvent.mts',
    '!src/lib/auth/authenticate.mts',
    '!src/lib/auth/issueSession.mts',
    '!src/lib/setup/setupToken.mts'
  ]
}
