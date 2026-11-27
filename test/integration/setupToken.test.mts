import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { checkSetupToken, issueSetupToken } from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { announceSetupToken } from '../../src/lib/setup/setupToken.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps } from '../support/server.mts'

let run: RedisTestRun
let db: Kysely<Database>

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
})

afterAll(async () => {
  await db.destroy()
  await run.close()
})

useEmptyAdminTable(() => db)

function captureOutput() {
  const printed: string[] = []

  return { printed, output: { print: (text: string) => void printed.push(text) } }
}

/** The token a banner shows: the one indented line. */
function tokenOf(banner: string): string {
  const line = banner.split('\n').find((candidate) => candidate.startsWith('    '))

  return (line ?? '').trim()
}

describe('announceSetupToken', () => {
  it('issues a token while there is no admin, prints it once, and the token works', async () => {
    const deps = createTestDeps(run, db)
    const { printed, output } = captureOutput()

    expect(await announceSetupToken(deps, output)).toBe(true)

    expect(printed).toHaveLength(1)
    const token = tokenOf(printed[0] ?? '')
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(await checkSetupToken(run.cluster, deps.keys, token)).toBe(true)
    expect(await checkSetupToken(run.cluster, deps.keys, `${token}x`)).toBe(false)
  })

  it('stores a digest, with a lifetime of 7 days: Redis never holds the token', async () => {
    const deps = createTestDeps(run, db)
    const { printed, output } = captureOutput()

    await announceSetupToken(deps, output)

    const stored = await run.cluster.get(deps.keys.setupToken())
    expect(stored).toMatch(/^[0-9a-f]{64}$/)
    expect(stored).not.toContain(tokenOf(printed[0] ?? ''))
    const ttl = await run.cluster.ttl(deps.keys.setupToken())
    expect(ttl).toBeGreaterThan(7 * 24 * 60 * 60 - 60)
    expect(ttl).toBeLessThanOrEqual(7 * 24 * 60 * 60)
  })

  it('replaces the token on every boot: only the last one printed works', async () => {
    const deps = createTestDeps(run, db)
    const first = captureOutput()
    const second = captureOutput()

    await announceSetupToken(deps, first.output)
    await announceSetupToken(deps, second.output)

    expect(await checkSetupToken(run.cluster, deps.keys, tokenOf(first.printed[0] ?? ''))).toBe(false)
    expect(await checkSetupToken(run.cluster, deps.keys, tokenOf(second.printed[0] ?? ''))).toBe(true)
  })

  it('prints nothing and deletes a leftover token once the admin exists', async () => {
    const deps = createTestDeps(run, db)
    const leftover = await issueSetupToken(run.cluster, deps.keys)
    await db.insertInto('admin').values({ email: 'owner@example.com', passwordHash: 'a-hash' }).execute()
    const { printed, output } = captureOutput()

    expect(await announceSetupToken(deps, output)).toBe(false)

    expect(printed).toEqual([])
    expect(await checkSetupToken(run.cluster, deps.keys, leftover)).toBe(false)
    expect(await run.cluster.get(deps.keys.setupToken())).toBeNull()
  })
})
