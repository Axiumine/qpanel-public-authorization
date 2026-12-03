import './test/support/gateEnv.mts'

import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// The config Stryker runs the suite under: the same two folders of tests as vitest.config.mts and no coverage block.
// Stryker drives its own per-test coverage instrumentation and would fight a v8 provider configured underneath it, and the
// `thresholds: { 100: true }` gate would fail the dry run the moment a mutant made a line unreachable, turning "this
// mutant survived" into "the whole run is red", which is not the question being asked.
//
// ⚠️ One project, not two: Stryker's vitest runner takes a single config. The integration tests are in it on purpose
// (every mutant is run against the real database and the real Redis cluster), so each of them starts from a clean state and
// tolerates what a killed mutant leaves behind: a run id of its own, explicit cleanup, and the admin lock.
// The graphql realm: see vitest.config.mts.
const graphqlEntry = createRequire(import.meta.url).resolve('graphql')

export default defineConfig({
  resolve: { alias: [{ find: /^graphql$/, replacement: graphqlEntry }] },
  test: {
    // `.mts` only: the property-based tests (test/property/*.ts) stay out, so that no random input decides whether a mutant dies.
    include: ['test/unit/**/*.test.mts', 'test/integration/**/*.test.mts'],
    setupFiles: ['./vitest.testNames.mts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000
  }
})
