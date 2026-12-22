import { createDatabase } from '@axiumine/qpanel-common/db/createDatabase'
import {
  createKeygripRing,
  KEYGRIP_ALGORITHM,
  KEYGRIP_POLL_MS,
  type KeygripRing,
  type KeygripWatcher,
  readKek,
  rotateKeygrip,
  seedKeygrip,
  watchKeygrip
} from '@axiumine/qpanel-common/session/keygrip'
import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { sessionVerifyKeyOf } from '@axiumine/qpanel-common/session/sessionSignature'
import Keygrip from 'keygrip'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { createServer } from '../../src/app.mts'
import type { AppDeps } from '../../src/deps.mts'
import { announceSetupToken } from '../../src/lib/setup/setupToken.mts'
import { connectRedis } from '../../src/redis.mts'
import { DATABASE_POOL_SIZE, reportPoolError, start } from '../../src/start.mts'
import { OTHER_SIGNER, OTHER_SIGNING_KEY, TEST_SIGNER, TEST_SIGNING_KEY, TEST_VERIFY_KEY } from '../support/sessionKeys.mts'

// `start` reaches Redis through this module only, so a unit test can hand it a store that answers nothing: the Keygrip record is
// missing, the boot fails, and what it had opened is released.
vi.mock('../../src/redis.mts', () => ({ connectRedis: vi.fn() }))

// The real `createDatabase`, watched: what the service asks of it is what a test of the values it passes can read.
vi.mock('@axiumine/qpanel-common/db/createDatabase', async (importOriginal) => {
  const original = await importOriginal<typeof import('@axiumine/qpanel-common/db/createDatabase')>()

  return { ...original, createDatabase: vi.fn(original.createDatabase) }
})

// The real `createServer`, watched: what the composition root hands the server is read here without a datastore.
vi.mock('../../src/app.mts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/app.mts')>()

  return { ...original, createServer: vi.fn(original.createServer) }
})

// The real watch, watched: what the composition root gives it and what it does with what it gets back.
vi.mock('@axiumine/qpanel-common/session/keygrip', async (importOriginal) => {
  const original = await importOriginal<typeof import('@axiumine/qpanel-common/session/keygrip')>()

  const watchedRing = vi.fn((...args: Parameters<typeof original.createKeygripRing>) => {
    const ring = original.createKeygripRing(...args)
    vi.spyOn(ring, 'stop')

    return ring
  })

  const watchedWatch = vi.fn((...args: Parameters<typeof original.watchKeygrip>) => {
    const watcher = original.watchKeygrip(...args)
    vi.spyOn(watcher, 'stop')

    return watcher
  })

  return { ...original, createKeygripRing: watchedRing, watchKeygrip: watchedWatch }
})

// The step after the watch starts. A test makes it fail, so that a boot ends there without a database.
vi.mock('../../src/lib/setup/setupToken.mts', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/lib/setup/setupToken.mts')>()

  return { ...original, announceSetupToken: vi.fn(original.announceSetupToken) }
})

/** The commands the Keygrip record and its watch take, over maps: no TTL, and `SET` in its `NX` form only. */
function keygripStore() {
  const hashes = new Map<string, Record<string, string>>()
  const strings = new Map<string, string>()

  return {
    hGetAll: (key: string) => Promise.resolve({ ...hashes.get(key) }),
    hSet: (key: string, value: Record<string, string>) => Promise.resolve(hashes.set(key, { ...hashes.get(key), ...value })),
    hDel: (key: string, field: string) => {
      const hash = hashes.get(key)

      return Promise.resolve(hash !== undefined && delete hash[field])
    },
    expire: () => Promise.resolve(1),
    set: (key: string, value: string) => {
      if (strings.has(key)) return Promise.resolve(null)
      strings.set(key, value)

      return Promise.resolve('OK')
    },
    del: (key: string) => Promise.resolve(strings.delete(key))
  }
}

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
    SESSION_SIGNING_KEY: TEST_SIGNING_KEY,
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

  it.each([
    ['not set', undefined],
    ['empty', '']
  ])('rejects a session signing key that is %s, naming the variable', async (_label, key) => {
    vi.mocked(connectRedis).mockClear()

    await expect(start(unreachableEnv({ SESSION_SIGNING_KEY: key }), silent)).rejects.toThrow(
      /^SESSION_SIGNING_KEY is not set\./u
    )

    expect(connectRedis).not.toHaveBeenCalled()
  })

  // ADR-053: the key is the seed of an Ed25519 key, base64 of exactly 32 bytes, written the way `openssl rand -base64 32` writes it.
  it.each([
    ['not base64', 'this is not base64!'],
    ['base64 of 31 bytes', Buffer.alloc(31, 7).toString('base64')],
    ['base64 of 33 bytes', Buffer.alloc(33, 7).toString('base64')],
    ['base64 of 32 bytes with its padding left off', TEST_SIGNING_KEY.replace(/=+$/u, '')]
  ])('rejects a session signing key that is %s, naming the variable and quoting none of it', async (_label, key) => {
    vi.mocked(connectRedis).mockClear()

    const failure: unknown = await start(unreachableEnv({ SESSION_SIGNING_KEY: key }), silent).catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(Error)
    expect(String((failure as Error).message)).toContain('SESSION_SIGNING_KEY')
    expect(String((failure as Error).message)).not.toContain(key)
    expect(connectRedis).not.toHaveBeenCalled()
  })

  it.each([
    ['the public key of another signing key', sessionVerifyKeyOf(OTHER_SIGNING_KEY)],
    ['text that is no key at all', 'this is not a key']
  ])('refuses to boot when SESSION_VERIFY_KEY is %s, naming both variables and quoting no key', async (_label, verifyKey) => {
    vi.mocked(connectRedis).mockClear()

    const failure: unknown = await start(unreachableEnv({ SESSION_VERIFY_KEY: verifyKey }), silent).catch(
      (error: unknown) => error
    )

    expect(failure).toBeInstanceOf(Error)
    const message = String((failure as Error).message)
    expect(message).toContain('SESSION_VERIFY_KEY')
    expect(message).toContain('SESSION_SIGNING_KEY')
    for (const secret of [verifyKey, TEST_VERIFY_KEY, TEST_SIGNING_KEY]) expect(message).not.toContain(secret)
    expect(connectRedis).not.toHaveBeenCalled()
    expect(silent.print).not.toHaveBeenCalled()
  })
})

describe('start, when the boot fails after it opened Redis and the pool', () => {
  const emptyStore = { hGetAll: () => Promise.resolve({}) }

  it('closes them and rejects with the cause', async () => {
    const close = vi.fn(() => Promise.resolve())
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: emptyStore, close } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)

    await expect(start(unreachableEnv(), silent)).rejects.toThrow(/^No Keygrip key set in Redis/)

    expect(close).toHaveBeenCalledOnce()
  })

  it.each([
    ['the public key of the signing key', TEST_VERIFY_KEY],
    ['empty', ''],
    ['absent', undefined]
  ])('boots past the session key check when SESSION_VERIFY_KEY is %s', async (_label, verifyKey) => {
    const close = vi.fn(() => Promise.resolve())
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: emptyStore, close } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)

    await expect(start(unreachableEnv({ SESSION_VERIFY_KEY: verifyKey }), silent)).rejects.toThrow(
      /^No Keygrip key set in Redis/
    )

    expect(close).toHaveBeenCalledOnce()
  })

  it('opens its database pool under the name of the service, small, and reports idle failures', async () => {
    const close = vi.fn(() => Promise.resolve())
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: emptyStore, close } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)

    await expect(start(unreachableEnv(), silent)).rejects.toThrow(/^No Keygrip key set in Redis/)

    // The name is a literal on purpose: it tells this service's connections apart in pg_stat_activity, and a test that read the
    // exported constant would agree with any value of it. (A real database could not tell: the workers of a mutation run share one.)
    expect(createDatabase).toHaveBeenCalledExactlyOnceWith({
      connectionString: unreachableEnv()['DATABASE_URL'],
      max: 5,
      applicationName: 'qpanel-public-authorization',
      onPoolError: reportPoolError
    })
  })

  it('logs a cleanup that fails on top of it, and still rejects with the cause', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const close = vi.fn(() => Promise.reject(new Error('The client is closed')))
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: emptyStore, close } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)

    await expect(start(unreachableEnv(), silent)).rejects.toThrow(/^No Keygrip key set in Redis/)

    expect(log).toHaveBeenCalledExactlyOnceWith('Cleanup after a failed start failed: Error: The client is closed')
  })
})

describe('start, with a Keygrip record', () => {
  /** A store that holds the Keygrip record of `unreachableEnv`, rotated once; the boot ends where the server would be built. */
  async function bootUpToTheServer() {
    const store = keygripStore()
    const env = unreachableEnv()
    const keyspace = createKeyspace(String(env['REDIS_KEY']))
    const kek = readKek(env['KEYGRIP_KEK'])
    await seedKeygrip(store, keyspace, kek)
    const { keys } = await rotateKeygrip(store, keyspace, kek)
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: store, close: () => Promise.resolve() } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)
    // The boot ends where the server would be built: nothing listens and no datastore is reached.
    vi.mocked(createServer).mockClear()
    vi.mocked(createServer).mockRejectedValueOnce(new Error('the boot stops here'))

    await expect(start(env, silent)).rejects.toThrow('the boot stops here')

    return { keys, handed: vi.mocked(createServer).mock.calls[0]?.[0] }
  }

  // ⚠️ A unit test on purpose: it cannot fail for a reason of the shared datastores, which a mutation run would count as a kill.
  it('hands the server a Keygrip over the stored keys, which signs with the older one while the newest is just minted', async () => {
    const { keys, handed } = await bootUpToTheServer()
    const { keygrip } = handed as AppDeps
    const [newest, previous] = keys.map((key) => key.material) as [string, string]
    const signedWith = (material: string) => new Keygrip([material], KEYGRIP_ALGORITHM).sign('data')

    expect(keys).toHaveLength(2)
    expect(keygrip.sign('data')).toBe(signedWith(previous))
    expect(keygrip.index('data', signedWith(newest))).toBe(1)
    expect(keygrip.index('data', signedWith('a key the record does not hold'))).toBe(-1)
  })

  // ADR-053: this service writes the sessions at login, so its keyspace holds the signer made from SESSION_SIGNING_KEY. Ed25519 is
  // deterministic, so the same key makes the same signature, and a different one does not.
  it('hands the server a keyspace that seals sessions with SESSION_SIGNING_KEY and no other key', async () => {
    const { handed } = await bootUpToTheServer()
    const { keys } = handed as AppDeps
    const key = keys.session('refresh:made-up')

    expect(keys.prefix).toBe('qpanel_dev:')
    const sealed = keys.sessions.seal(key, { adminId: '1' })
    expect(sealed).toEqual(TEST_SIGNER.seal(key, { adminId: '1' }))
    expect(sealed).not.toEqual(OTHER_SIGNER.seal(key, { adminId: '1' }))
    expect(keys.sessions.open(key, sealed)).toEqual({ adminId: '1' })
    expect(OTHER_SIGNER.open(key, sealed)).toEqual({})
  })
})

describe('start, the Keygrip watch', () => {
  /** A boot over a fake store that ends after the watch has started: what `start` gave the watch and what the server holds. */
  async function bootPastTheWatch(keygripPollMs?: number) {
    const store = keygripStore()
    const env = unreachableEnv()
    const keyspace = createKeyspace(String(env['REDIS_KEY']))
    const kek = readKek(env['KEYGRIP_KEK'])
    await seedKeygrip(store, keyspace, kek)
    await rotateKeygrip(store, keyspace, kek)
    vi.mocked(connectRedis).mockResolvedValueOnce({ client: store, close: () => Promise.resolve() } as unknown as Awaited<
      ReturnType<typeof connectRedis>
    >)
    vi.mocked(createServer).mockClear()
    vi.mocked(watchKeygrip).mockClear()
    vi.mocked(announceSetupToken).mockRejectedValueOnce(new Error('the boot stops here'))

    await expect(start(env, silent, keygripPollMs)).rejects.toThrow('the boot stops here')

    const [[options]] = vi.mocked(watchKeygrip).mock.calls as [Parameters<typeof watchKeygrip>]
    const { keygrip } = vi.mocked(createServer).mock.calls[0]?.[0] as AppDeps

    return { store, keyspace, kek, options, keygrip }
  }

  it('watches the record it booted from, under the name of the service', async () => {
    const { store, kek, options } = await bootPastTheWatch()

    expect(options).toMatchObject({
      client: store,
      kek,
      service: 'qpanel-public-authorization',
      intervalMs: KEYGRIP_POLL_MS,
      version: 2
    })
  })

  it('polls as often as it is told', async () => {
    const { options } = await bootPastTheWatch(10)

    expect(options.intervalMs).toBe(10)
  })

  it('signs with the keys the watch hands it, on the instance the server holds', async () => {
    const { options, keygrip } = await bootPastTheWatch()
    const material = 'a key that was rotated in a while ago'

    await options.onChange({ version: 3, keys: [{ id: 'made-up', material, createdAt: new Date(0).toISOString() }] })

    expect(keygrip.sign('data')).toBe(new Keygrip([material], KEYGRIP_ALGORITHM).sign('data'))
  })

  it('logs a poll that fails, and nothing else', async () => {
    const { options } = await bootPastTheWatch()
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)

    options.onError(new Error('the record cannot be read'))

    expect(log).toHaveBeenCalledExactlyOnceWith('Signing key reload failed: Error: the record cannot be read')
  })

  it('stops the watch with the rest, which takes the service off the list of holders', async () => {
    const { store, keyspace } = await bootPastTheWatch(10)

    expect((vi.mocked(watchKeygrip).mock.results[0]?.value as KeygripWatcher).stop).toHaveBeenCalledOnce()
    await expect(store.hGetAll(keyspace.keygripHolders())).resolves.toEqual({})
  })

  it('ends the wait of the key ring too', async () => {
    vi.mocked(createKeygripRing).mockClear()

    await bootPastTheWatch()

    expect((vi.mocked(createKeygripRing).mock.results[0]?.value as KeygripRing).stop).toHaveBeenCalledOnce()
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
