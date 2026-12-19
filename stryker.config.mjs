import { availableParallelism } from 'node:os'
import process from 'node:process'

// Every worker is a process with connections of its own to one database, and the app role may hold only so many: the limit is
// `CONNECTION LIMIT` of `qpanel_<env>_app` in qpanel-db-setup's `sql/bootstrap.sql`, shared by every suite on that database: 40.
// On CI the database belongs to the job, and gates.yml raises the role's limit and the server's `max_connections` to what the
// cores of the runner need (8 connections a worker and 8 spare), then hands the figure to this file. Nothing else raises it.
const RAISED_ROLE_CONNECTION_LIMIT = Number.parseInt(process.env.MUTATION_ROLE_CONNECTION_LIMIT ?? '', 10)
const APP_ROLE_CONNECTION_LIMIT = RAISED_ROLE_CONNECTION_LIMIT > 0 ? RAISED_ROLE_CONNECTION_LIMIT : 40
// The most one worker can hold at once (it runs one test file, one test, at a time): the pool of the test file (2,
// `openTestDatabase`), the admin lock (1) and the pool of a service started with `start()` (5, DATABASE_POOL_SIZE).
const CONNECTIONS_PER_WORKER = 2 + 1 + 5
// Left free. A workstation's `qpanel_test` is shared with the other repositories' suites, and 16 is two of them at their
// worst. On CI the database belongs to the job: the spare is for the sessions of killed workers the server still holds.
const SPARE_CONNECTIONS = process.env.CI ? 8 : 16
// 3 on a workstation, 4 on CI that did not raise the limit, one a core on CI that did (gates.yml).
const WORKERS_THE_DATABASE_ADMITS = Math.floor((APP_ROLE_CONNECTION_LIMIT - SPARE_CONNECTIONS) / CONNECTIONS_PER_WORKER)
// The cores to leave alone, so a workstation stays usable. A CI runner is dedicated to the job.
const SPARE_CORES = process.env.CI ? 0 : 4

/** @type {import('@stryker-mutator/api/core').PartialStrykerOptions} */
export default {
  testRunner: 'vitest',
  vitest: {
    configFile: 'vitest.mutation.config.mts'
  },
  coverageAnalysis: 'perTest',
  // `json` is what scripts/mutation-infra-check.mjs reads, straight after the run (`yarn test:mutation`).
  reporters: ['clear-text', 'progress', 'html', 'json'],
  jsonReporter: { fileName: 'reports/mutation/mutation.json' },
  /**
   * As many workers as the database admits (the arithmetic above), and no more than there are cores to give them.
   *
   * ⚠️ "It still scored 100" is **not** a measure of a good concurrency, and must not justify the next change. A test that
   * fails because the server refused its connection, or cancelled its wait, is recorded as a *killed* mutant: overload
   * inflates the score, so 100 at any concurrency is consistent with a gate that has quietly stopped checking. This repo ran
   * one worker per core: on 32 cores, 174 of the 483 kills and runtime errors of one run were "too many connections" and
   * statement timeouts, the score read 100, and CI found a mutant no test looked at. scripts/mutation-infra-check.mjs fails
   * the gate on such a reason; raising this limit means redoing the arithmetic, not trying whether the score still reads 100.
   *
   * The integration tests of every worker share one database and one Redis user. They are safe side by side because
   * each one has a Redis prefix of its own and the ones that touch the `admin` singleton hold the admin lock
   * (test/support/db.mts), so workers queue for it instead of corrupting each other's rows.
   */
  concurrency: Math.max(1, Math.min(WORKERS_THE_DATABASE_ADMITS, availableParallelism() - SPARE_CORES)),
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
    /*
     * scripts/ is not listed: `mutate` names what the service ships. The gate's own tooling (coverage-audit.mjs,
     * mutation-infra*.mjs) runs around this run, not in it; mutation-infra.mjs is held to 100% coverage in
     * vitest.config.mts and test/unit/mutationInfra.test.mts pins every message it knows and every way it fails.
     */
  ]
}
