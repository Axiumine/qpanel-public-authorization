import { availableParallelism } from 'node:os'
import process from 'node:process'

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.mutation.config.mts'
  },
  coverageAnalysis: 'perTest',
  reporters: ['clear-text', 'progress', 'html'],
  /**
   * One worker per core, minus four on a workstation so the desktop stays usable.
   *
   * ⚠️ "It still scored 100" is **not** a measure of a good concurrency, and must not justify the next change. A
   * starved worker misses a deadline, its test fails, and Stryker records the mutant as *killed*: overload inflates
   * the score, so 100 at any concurrency is consistent with a gate that has quietly stopped checking. What to
   * compare when touching this is the set of non-killed mutants, where load surfaces first.
   *
   * The integration tests of every worker share one database and one Redis user. They are safe side by side because
   * each one has a Redis prefix of its own and the ones that touch the `admin` singleton hold the admin lock
   * (test/support/adminLock.mts), so workers queue for it instead of corrupting each other's rows.
   *
   * On CI, one worker per core and no spare: the runner is dedicated to the job.
   */
  concurrency: process.env.CI ? availableParallelism() : Math.max(1, availableParallelism() - 4),
  timeoutMS: 120000,
  // ⚠️ Never lower `break`. A surviving mutant in the login path is an untested branch of the vault's front door.
  thresholds: { high: 100, low: 100, break: 100 },
  /**
   * Scan and coverage output, copied into the sandbox for no reason. Stryker's always-ignored list covers only
   * `node_modules`, `.git`, `/reports`, `*.tsbuildinfo`, `/stryker.log` and `.stryker-tmp`; `ignorePatterns` itself
   * defaults to empty. `.qodana/` alone is tens of megabytes, and `disableTypeChecks` descends into dotted
   * directories, so a parse error in Qodana's own HTML report would be logged on every run. The env file holds the
   * credentials of the test datastores: keeping it out of the sandbox keeps it out of one more place. The tests find
   * it again by walking up from the sandbox to this repo (test/support/env.mts).
   */
  ignorePatterns: ['.qodana', 'coverage', 'dist', '.env', '.env.*'],
  mutate: [
    'src/**/*.mts',
    /*
     * src/index.mts is the process wiring: it loads the env files, calls start() and stops it on a signal. Everything it
     * decides lives in src/start.mts, which IS mutated. Killing a mutant in the wiring would take a test that spawns the
     * process only to assert on its exit code. vitest.config.mts leaves it out of coverage for the same reason.
     */
    '!src/index.mts'
  ]
}
