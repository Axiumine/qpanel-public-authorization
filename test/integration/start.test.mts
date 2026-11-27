import { randomBytes } from 'node:crypto'
import { createServer as createNetServer, type Server } from 'node:net'

import { seedKeygrip } from '@thedoctorweb_agency/qpanel-common/session/keygrip'
import { createKeyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import { ENDPOINT } from '../../src/app.mts'
import { start } from '../../src/start.mts'
import { testDatabaseUrl } from '../support/db.mts'
import { openRedisTestRun, type RedisTestRun } from '../support/redis.mts'

// ⚠️ One boot test file per process: koa-utils builds its Redis client when its module is first evaluated, and `start` closes
// it when the service stops. The tests below run one after the other and each one opens and closes it again.

let run: RedisTestRun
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
    ...overrides
  }
}

beforeAll(async () => {
  run = await openRedisTestRun()
})

beforeEach(() => {
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  output.print.mockClear()
})

afterEach(() => {
  vi.restoreAllMocks()
})

afterAll(async () => {
  await run.close()
})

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
        expect(output.print).toHaveBeenCalledExactlyOnceWith(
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
  })
})
