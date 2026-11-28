import { createDatabase } from '@thedoctorweb_agency/qpanel-common/db/createDatabase'
import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'
import pg from 'pg'
import { afterEach, beforeEach } from 'vitest'

import { requireEnv } from './env.mts'

/**
 * The test database as the role the services use: `qpanel_test_app`, data access and no DDL. The URL is checked before it is
 * used, so a wrong variable cannot point a test run at `qpanel_dev`, `qpanel_prod` or a migrator, which owns every table.
 * ⚠️ The URL holds the password: it is never printed, and the message below does not quote it.
 */
export function testDatabaseUrl(): string {
  const url = requireEnv('DATABASE_URL_TEST')
  const { pathname, username } = new URL(url)

  if (pathname !== '/qpanel_test' || username !== 'qpanel_test_app') {
    throw new Error(
      'DATABASE_URL_TEST is not the qpanel_test database as qpanel_test_app: the integration tests use that and nothing else.'
    )
  }

  return url
}

/**
 * A Kysely instance over the test database, two connections at most: the app role is limited to 40 connections for the four
 * services and for every test run at once, Stryker's workers included.
 */
export function openTestDatabase(): Kysely<Database> {
  return createDatabase({ connectionString: testDatabaseUrl(), max: 2, applicationName: 'qpanel-public-authorization-test' })
}

/**
 * The key of the PostgreSQL advisory lock every test that touches the `admin` singleton holds while it does. ⚠️ **One lock
 * for the table, not one per test**: `admin` has one row, ever, and `qpanel_test` is shared by the four services' suites
 * and by every Stryker worker. Two tests that each insert "the" admin would fail on the constraint, or worse, pass by luck.
 * The other services' tests that insert an admin take this same key.
 */
export const ADMIN_LOCK_KEY = 4_141_000_001

/** Waits for the admin lock, and fails loudly instead of waiting for ever behind a worker that died holding it. */
const ADMIN_LOCK_WAIT_MS = 100_000

/**
 * What the hook that waits for the lock is given: longer than the wait, so that what ends a hopeless wait is the lock's own
 * message and not the test runner's (30 s by configuration), which says nothing about a lock.
 */
const ADMIN_LOCK_HOOK_MS = ADMIN_LOCK_WAIT_MS + 20_000

export interface AdminLock {
  release(): Promise<void>
}

/**
 * Takes the admin lock on a connection of its own: an advisory lock belongs to the session that took it, and a pooled
 * connection could be handed to someone else between the lock and the unlock. Closing the connection releases the lock, which
 * is also what happens when a worker is killed.
 */
export async function acquireAdminLock(): Promise<AdminLock> {
  const client = new pg.Client({
    connectionString: testDatabaseUrl(),
    application_name: 'qpanel-public-authorization-test-lock'
  })
  await client.connect()

  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error('Timed out waiting for the admin lock: another test run holds it.'))
    }, ADMIN_LOCK_WAIT_MS)
  })

  try {
    // ⚠️ This connection only. The app role cancels a statement after 15 s (`sql/bootstrap.sql`), and waiting behind another
    // worker's test is a statement: a cancelled wait fails a test that never ran, which a mutation run counts as a kill. The
    // timer above bounds the wait instead.
    await client.query('SET statement_timeout = 0')
    await Promise.race([client.query('SELECT pg_advisory_lock($1)', [ADMIN_LOCK_KEY]), timeout])
  } catch (error) {
    await client.end()
    throw error
  } finally {
    clearTimeout(timer)
  }

  return { release: () => client.end() }
}

/**
 * For a test file whose tests read or write the `admin` row: every test starts with the table empty, under the lock, and
 * leaves it empty. Emptying it first (not only afterwards) is what makes the file tolerate a mutant that was killed half way
 * and left a row behind. `qpanel_test` holds no real data, and the lock keeps this from deleting another test's row.
 */
export function useEmptyAdminTable(db: () => Kysely<Database>): void {
  let lock: AdminLock | undefined

  beforeEach(async () => {
    lock = await acquireAdminLock()
    await db().deleteFrom('admin').execute()
  }, ADMIN_LOCK_HOOK_MS)

  afterEach(async () => {
    try {
      await db().deleteFrom('admin').execute()
    } finally {
      await lock?.release()
      lock = undefined
    }
  })
}
