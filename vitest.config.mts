import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// graphql throws "Cannot use GraphQLSchema from another module or realm" when two copies of it meet, and under vitest they do:
// Vite resolves `graphql` for the sources to `index.mjs` (the `module` field), while Node resolves it, for Apollo, its koa
// integration and koa-utils (which vitest leaves to Node), to `index.js` (`main`). Aliasing the bare name to the file Node
// picks gives every importer the same copy, and `resolver()` can tell a GraphQLError of koa-utils' `throw*` helpers from a bug.
const graphqlEntry = createRequire(import.meta.url).resolve('graphql')
const resolve = { alias: [{ find: /^graphql$/, replacement: graphqlEntry }] }

// Two projects, one aggregated coverage report that must reach 100% on all four metrics:
//
//   unit         pure parts and fakes: no datastore, no network (`vitest run --project unit`).
//   integration  the real server on an ephemeral port, over the real `qpanel_test` database (the app role) and the real Redis
//                cluster (the `qpanel_dev` user, under `qpanel_dev:test:<run id>:`). Needs DATABASE_URL_TEST and the REDIS_*
//                variables: test/support/env.mts reads them from the workspace's `.env.shared` and this repo's own env file.
//
// ⚠️ Coverage is gated at 100%. Never lower it: a commit that needs a lower threshold needs a test instead.
export default defineConfig({
  test: {
    coverage: {
      provider: 'v8',
      // ⚠️ `include` is what makes the thresholds below mean anything, and it is not optional. Without it the v8 provider
      // reports only the files a test actually imported: a source file no suite ever loads is ABSENT from the report
      // rather than listed at 0%, so a 100% gate passes over it. The glob names every shipped source file, so a new one is
      // force-listed at 0% and takes the run red until it has a test. scripts/coverage-audit.mjs, which `yarn test:cov`
      // runs right after vitest, proves the list is complete.
      //
      // Do not add `all` or `extension` here: vitest 4 removed both from CoverageOptions and nothing reads them.
      // The two scripts are the mutation gate's infrastructure check: a gate that is wrong is silent, so it is covered too.
      include: ['src/**/*.mts', 'scripts/mutation-infra.mjs', 'scripts/mutation-infra-check.mjs'],
      // src/index.mts is the process wiring: it loads the env files, calls start() and stops it on a signal. Everything it
      // decides lives in src/start.mts, which IS covered. Named file by file, never as a glob, so the next file added under
      // src/ cannot be exempted by accident. coverage-exempt.txt names it too, and the audit fails when the two disagree.
      // scripts/mutation-infra-check.mjs is the same kind of wiring (a process exit code), run as a process by its test.
      exclude: ['src/index.mts', 'scripts/mutation-infra-check.mjs'],
      reporter: ['text', 'text-summary', 'html', 'lcov'],
      thresholds: { 100: true }
    },
    projects: [
      {
        resolve,
        test: {
          name: 'unit',
          // The `.ts` files are the property-based tests (fast-check): no datastore either. The extension is the one OpenSSF
          // Scorecard's Fuzzing check reads.
          include: ['test/unit/**/*.test.mts', 'test/property/**/*.property.test.ts'],
          // Caps how long a test's name may be: the mutation gate selects tests by name, and past a size it cannot.
          setupFiles: ['./vitest.testNames.mts']
        }
      },
      {
        resolve,
        test: {
          name: 'integration',
          include: ['test/integration/**/*.test.mts'],
          setupFiles: ['./vitest.testNames.mts'],
          // Every file shares one database, one admin row and one Redis user. test/support/adminLock.mts serialises the
          // files of other processes (Stryker's workers); within this process they run one after the other.
          fileParallelism: false,
          testTimeout: 30000,
          hookTimeout: 30000
        }
      }
    ]
  }
})
