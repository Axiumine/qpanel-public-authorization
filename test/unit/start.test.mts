import { afterEach, describe, expect, it, vi } from 'vitest'

import { DATABASE_POOL_SIZE, reportPoolError, start } from '../../src/start.mts'

/** A complete environment whose datastores do not exist: `start` must fail before it opens any of them. */
function unreachableEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PORT: '0',
    DATABASE_URL: 'postgres://qpanel_test_app:placeholder@db.invalid:5432/qpanel_test',
    REDIS_IS_CLUSTER: '1',
    REDIS_DB1_HOST: 'redis1.invalid',
    REDIS_DB1_PORT: '6379',
    REDIS_DB2_HOST: 'redis2.invalid',
    REDIS_DB2_PORT: '6379',
    REDIS_DB3_HOST: 'redis3.invalid',
    REDIS_DB3_PORT: '6379',
    REDIS_USERNAME: 'qpanel_dev',
    REDIS_PASSWORD: 'placeholder',
    REDIS_KEY: 'qpanel_dev:',
    KEYGRIP_KEK: Buffer.alloc(32, 1).toString('base64'),
    ...overrides
  }
}

const silent = { print: vi.fn() }

afterEach(() => {
  vi.restoreAllMocks()
})

describe('start, before it opens anything', () => {
  it('rejects a configuration that is incomplete, naming the variable', async () => {
    await expect(start(unreachableEnv({ PORT: '' }), silent)).rejects.toThrow('PORT is not set.')
    expect(silent.print).not.toHaveBeenCalled()
  })

  it('rejects a Redis key prefix that is not a qPanel one', async () => {
    await expect(start(unreachableEnv({ REDIS_KEY: 'someone_else:' }), silent)).rejects.toThrow()
  })

  it('rejects a Keygrip key-encryption key of the wrong size without quoting it', async () => {
    const failure: unknown = await start(unreachableEnv({ KEYGRIP_KEK: 'c2hvcnQ=' }), silent).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error).message)).not.toContain('c2hvcnQ=')
  })
})

describe('reportPoolError', () => {
  it('logs an idle-connection failure on one line, as a notice', () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    reportPoolError(new Error('terminating connection due to administrator command'))

    expect(log).toHaveBeenCalledExactlyOnceWith(
      'PostgreSQL pool error: Error: terminating connection due to administrator command'
    )
  })

  it('belongs to a pool that stays small: the app role has 40 connections for four services', () => {
    expect(DATABASE_POOL_SIZE).toBe(5)
  })
})
