import { createRequire } from 'node:module'

import { defineConfig } from 'vitest/config'

// The config `yarn test:mutation:ci` runs Stryker under: vitest.mutation.config.mts without the integration folder. A CI
// runner has no PostgreSQL schema and no Redis cluster for it (README, "CI"), so only the tests that need neither run here.
// The graphql realm: see vitest.config.mts.
const graphqlEntry = createRequire(import.meta.url).resolve('graphql')

export default defineConfig({
  resolve: { alias: [{ find: /^graphql$/, replacement: graphqlEntry }] },
  test: {
    include: ['test/unit/**/*.test.mts'],
    setupFiles: ['./vitest.testNames.mts'],
    fileParallelism: false,
    testTimeout: 30000,
    hookTimeout: 30000
  }
})
