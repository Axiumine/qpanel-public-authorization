import type { Database } from '@thedoctorweb_agency/qpanel-common/db/schema'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestServer } from '../support/server.mts'

const QUERY = '{ setupStatus { adminExists } }'

let run: RedisTestRun
let db: Kysely<Database>
let server: TestServer

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
  server = await listenTestServer(createTestDeps(run, db))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await server.stop()
  await db.destroy()
  await run.close()
})

useEmptyAdminTable(() => db)

describe('setupStatus', () => {
  it('says the admin does not exist while the table is empty', async () => {
    const response = await postGraphQL(server, QUERY)

    expect(response.status).toBe(200)
    expect(response.body).toEqual({ data: { setupStatus: { adminExists: false } } })
  })

  it('says the admin exists once the row is there, and reveals nothing else about it', async () => {
    await db.insertInto('admin').values({ email: 'owner@example.com', passwordHash: 'not-a-real-hash' }).execute()

    const response = await postGraphQL(server, QUERY)

    expect(response.body).toEqual({ data: { setupStatus: { adminExists: true } } })
    const probe = await postGraphQL(server, '{ setupStatus { email } }')
    expect(probe.status).toBe(400)
  })

  it('needs no session: it is public', async () => {
    const response = await postGraphQL(
      server,
      QUERY,
      {},
      { authorization: 'Bearer access:00000000-0000-4000-8000-000000000000' }
    )

    expect(response.body.data.setupStatus.adminExists).toBe(false)
  })

  it('answers a 500 that quotes nothing of the failure when the database fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    vi.spyOn(db, 'selectFrom').mockImplementationOnce(() => {
      throw new Error('connect ECONNREFUSED 192.168.100.201:5432')
    })

    const response = await postGraphQL(server, QUERY)

    // `throwInternalError` carries `extensions.http.status = 500`, and with no data left (the field is non-null) Apollo uses it.
    expect(response.status).toBe(500)
    expect(response.body.data).toBeNull()
    expect(response.body.errors).toHaveLength(1)
    expect(response.body.errors[0].message).toBe('Internal Server Error')
    expect(JSON.stringify(response.body)).not.toContain('192.168')
    expect(log).toHaveBeenCalledExactlyOnceWith('GraphQL resolver failed: Error: connect ECONNREFUSED 192.168.100.201:5432')
  })
})
