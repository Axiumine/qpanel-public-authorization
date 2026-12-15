import { randomInt } from 'node:crypto'

import type { Database } from '@axiumine/qpanel-common/db/schema'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import type { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

import { newTestClient, type TestClient } from '../support/client.mts'
import { openTestDatabase, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { createTestDeps, listenTestServer, postGraphQL, type TestServer } from '../support/server.mts'

const QUERY = '{ setupStatus { adminExists } }'

let run: RedisTestRun
let db: Kysely<Database>
let server: TestServer
// The same Redis prefix, but a proxy in front: a client is told apart by its `X-Forwarded-For`, so a test of the limit has an address of its own.
let proxied: TestServer

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
  server = await listenTestServer(createTestDeps(run, db))
  proxied = await listenTestServer(createTestDeps(run, db, { trustProxy: true }))
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await proxied.stop()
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
      throw new Error('connect ECONNREFUSED 192.0.2.201:5432')
    })

    const response = await postGraphQL(server, QUERY)

    // `throwInternalError` carries `extensions.http.status = 500`, and with no data left (the field is non-null) Apollo uses it.
    expect(response.status).toBe(500)
    expect(response.body.data).toBeNull()
    expect(response.body.errors).toHaveLength(1)
    expect(response.body.errors[0].message).toBe('Internal Server Error')
    expect(JSON.stringify(response.body)).not.toContain('192.0.2.201')
    expect(log).toHaveBeenCalledExactlyOnceWith('GraphQL resolver failed: Error: connect ECONNREFUSED 192.0.2.201:5432')
  })
})

describe('setupStatus and its rate limit', () => {
  const ask = (client: TestClient) => postGraphQL(proxied, QUERY, {}, client.headers)

  it('refuses the sixty-first call of one network in a minute with 429, before it asks the database, and spares another network', async () => {
    const client = newTestClient('status-limit')
    for (let call = 0; call < RATE_LIMITS.setupStatus.limit; call++) expect((await ask(client)).status).toBe(200)
    const select = vi.spyOn(db, 'selectFrom')

    const refused = await ask(client)

    expect(refused.status).toBe(429)
    expect(refused.body.errors[0].extensions.description).toBe('Too many attempts. Try again later.')
    expect(select).not.toHaveBeenCalled()
    expect((await ask(newTestClient('status-limit-other'))).status).toBe(200)
  })

  it('counts an IPv6 client by its /64: the sixty-first call from another address of the same network is refused', async () => {
    const group = () => randomInt(0x10000).toString(16)
    const network = `2001:db8:${group()}:${group()}`
    const first = newTestClient('status-limit-v6-first', `${network}::1`)
    const second = newTestClient('status-limit-v6-second', `${network}:a:b:c:d`)
    for (let call = 0; call < RATE_LIMITS.setupStatus.limit; call++) expect((await ask(first)).status).toBe(200)

    expect((await ask(second)).status).toBe(429)
    expect((await ask(newTestClient('status-limit-v6-other', `2001:db8:${group()}:${group()}::1`))).status).toBe(200)
  })
})
