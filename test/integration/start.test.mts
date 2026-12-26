import { randomBytes } from 'node:crypto'
import { createServer as createNetServer, type Server } from 'node:net'

import type { Database } from '@axiumine/qpanel-common/db/schema'
import { listKeygripHolders, rotateKeygrip, seedKeygrip } from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { checkSetupToken } from '@axiumine/qpanel-common/session/oneShotTokens'
import { Kysely } from 'kysely'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT } from '../../src/app.mts'
import { APPLICATION_NAME, start } from '../../src/start.mts'
import { openTestDatabase, testDatabaseUrl, useEmptyAdminTable } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'
import { TEST_SIGNER, TEST_SIGNING_KEY } from '../support/sessionKeys.mts'

// ⚠️ One boot test file per process: koa-utils builds its Redis client when its module is first evaluated, and `start` closes
// it when the service stops. The tests below run one after the other and each one opens and closes it again.

let run: RedisTestRun
let db: Kysely<Database>
const kek = randomBytes(32)
const output = { print: vi.fn<(text: string) => void>() }

function envFor(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    PORT: '0',
    HOST: '127.0.0.1',
    NODE_ENV: 'test',
    TRUST_PROXY: '',
    DATABASE_URL: testDatabaseUrl(),
    REDIS_KEY: run.prefix,
    KEYGRIP_KEK: kek.toString('base64'),
    // The test key, whatever the shell exports; no verify key, which a boot checks only when one is set.
    SESSION_SIGNING_KEY: TEST_SIGNING_KEY,
    SESSION_VERIFY_KEY: '',
    ...overrides
  }
}

beforeAll(async () => {
  run = await openRedisTestRun()
  db = openTestDatabase()
})

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  output.print.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await db.destroy()
  await run.close()
})

// Booting reads the admin table (to decide whether to announce a setup token), so every test of this file holds the admin lock.
useEmptyAdminTable(() => db)

/**
 * `start` on a port named beforehand. Between the probe's close and the bind the port is nobody's, and a port 0 listener of
 * another test file, or a connection the boot itself opens, may get it: then another port is asked for.
 */
async function startOnFreePort() {
  for (let attempt = 1; ; attempt++) {
    const probe: Server = createNetServer()
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve))
    const { port } = probe.address() as { port: number }
    await new Promise((resolve) => probe.close(resolve))

    try {
      return { port, service: await start(envFor({ PORT: String(port) }), output) }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE' || attempt === 5) {
        throw error
      }
    }
  }
}

describe('start', () => {
  it('releases what it opened and rejects when the Keygrip record is not in Redis', async () => {
    await expect(start(envFor(), output)).rejects.toThrow(/^No Keygrip key set in Redis/)

    expect(output.print).not.toHaveBeenCalled()
  })

  it('refuses a record wrapped under another key-encryption key, and says nothing of either key', async () => {
    const other = await openRedisTestRun()

    try {
      await seedKeygrip(other.cluster, createKeyspace(other.prefix), randomBytes(32))

      const failure: unknown = await start(envFor({ REDIS_KEY: other.prefix }), output).catch((error: unknown) => error)

      expect((failure as Error).message).toBe(
        'KEYGRIP_KEK is not base64 of 32 bytes, or is not the key the Keygrip record was wrapped under.'
      )
    } finally {
      await other.close()
    }
  })

  // A record of its own: the rotation would change the version the tests below read in the line the service prints.
  it('takes a rotation of the signing keys without a restart, and leaves the holders when it stops', async () => {
    const other = await openRedisTestRun()

    try {
      const keys = createKeyspace(other.prefix)
      await seedKeygrip(other.cluster, keys, kek)
      const service = await start(envFor({ REDIS_KEY: other.prefix }), output, 20)

      try {
        await rotateKeygrip(other.cluster, keys, kek)
        await vi.waitFor(async () =>
          expect(await listKeygripHolders(other.cluster, keys)).toMatchObject([{ service: APPLICATION_NAME, version: 2 }])
        )
      } finally {
        await service.stop()
      }

      await expect(listKeygripHolders(other.cluster, keys)).resolves.toEqual([])
    } finally {
      await other.close()
    }
  })

  describe('with the Keygrip record in place', () => {
    beforeAll(async () => {
      await seedKeygrip(run.cluster, createKeyspace(run.prefix), kek)
    })

    it('releases what it opened and rejects when the port is taken', async () => {
      const taken: Server = createNetServer()
      await new Promise<void>((resolve) => taken.listen(0, '127.0.0.1', resolve))
      const { port } = taken.address() as { port: number }

      try {
        await expect(start(envFor({ PORT: String(port) }), output)).rejects.toMatchObject({ code: 'EADDRINUSE' })
        expect(output.print).not.toHaveBeenCalled()
      } finally {
        await new Promise((resolve) => taken.close(resolve))
      }
    })

    it('listens, serves, says where, and stops cleanly, twice if asked', async () => {
      const service = await start(envFor(), output)

      try {
        expect(service.port).toBeGreaterThan(0)
        expect(output.print).toHaveBeenNthCalledWith(
          1,
          `Serving http://127.0.0.1:${String(service.port)}${ENDPOINT} (Keygrip key set version 1).\n`
        )

        const health = await fetch(`http://127.0.0.1:${String(service.port)}/health`)
        expect(health.status).toBe(200)
      } finally {
        await service.stop()
        await service.stop()
      }

      await expect(fetch(`http://127.0.0.1:${String(service.port)}/health`)).rejects.toThrow()
    })

    it('stops the server first and the rest after it, then rejects with the failure of a cleanup that failed', async () => {
      const service = await start(envFor(), output)
      const destroy = vi.spyOn(Kysely.prototype, 'destroy').mockRejectedValueOnce(new Error('the pool did not close'))

      await expect(service.stop()).rejects.toThrow('the pool did not close')

      expect(destroy).toHaveBeenCalledOnce()
      await expect(fetch(`http://127.0.0.1:${String(service.port)}/health`)).rejects.toThrow()
      await expect(service.stop()).resolves.toBeUndefined()
    })

    it('listens on the port and the address it is configured with, and on no other', async () => {
      const { port, service } = await startOnFreePort()

      try {
        expect(service.port).toBe(port)
        expect((await fetch(`http://127.0.0.1:${String(port)}/health`)).status).toBe(200)
        // Bound to the loopback IPv4 address only: the IPv6 loopback does not reach it.
        await expect(fetch(`http://[::1]:${String(port)}/health`)).rejects.toThrow()
      } finally {
        await service.stop()
      }
    })

    it('prints the setup token once, after the service is up, while there is no admin', async () => {
      const service = await start(envFor(), output)

      try {
        expect(output.print).toHaveBeenCalledTimes(2)
        const banner = String(output.print.mock.calls[1]?.[0])
        const token = banner
          .split('\n')
          .find((line) => line.startsWith('    '))
          ?.trim()
        expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/)
        expect(await checkSetupToken(run.cluster, createKeyspace(run.prefix, TEST_SIGNER), String(token))).toBe(true)
        expect(output.print.mock.calls.filter(([text]) => String(text).includes(String(token)))).toHaveLength(1)
      } finally {
        await service.stop()
      }
    })

    it('prints no setup token once the admin exists', async () => {
      await db.insertInto('admin').values({ email: 'owner@example.com', passwordHash: 'a-hash' }).execute()
      const service = await start(envFor(), output)

      try {
        expect(output.print).toHaveBeenCalledOnce()
        expect(String(output.print.mock.calls[0]?.[0])).toMatch(/^Serving /)
      } finally {
        await service.stop()
      }
    })

    it('releases what it opened and rejects when the admin table cannot be read at boot', async () => {
      const unreachable = testDatabaseUrl().replace('/qpanel_test', '/qpanel_no_such_database')

      await expect(start(envFor({ DATABASE_URL: unreachable }), output)).rejects.toThrow()

      // It had started listening by then, and said so; no setup token was printed.
      expect(output.print).toHaveBeenCalledOnce()
      expect(String(output.print.mock.calls[0]?.[0])).toMatch(/^Serving /)
    })
  })
})
