import { createKeyspace } from '@axiumine/qpanel-common/session/keyspace'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { describe, expect, it } from 'vitest'

import type { AppDeps } from '../../src/deps.mts'
import { enforceBelowLimit, enforceRateLimit, recordFailure } from '../../src/lib/graphql/rateLimit.mts'
import { rateLimitIdentity, UNKNOWN_CLIENT } from '../../src/lib/http/client.mts'

/** A Redis that counts: `incr` answers the number of calls so far, and the window is always already armed. */
function countingRedis() {
  const calls: string[] = []
  const redis = {
    incr: (key: string) => {
      calls.push(key)

      return Promise.resolve(calls.length)
    },
    ttl: () => Promise.resolve(60),
    expire: () => Promise.resolve(1)
  }

  return { calls, deps: { redis, keys: createKeyspace('qpanel_dev:') } as unknown as Pick<AppDeps, 'redis' | 'keys'> }
}

describe('enforceRateLimit', () => {
  it('lets the calls up to the limit through and refuses the next with a 429', async () => {
    const { deps } = countingRedis()
    const policy = { bucket: 'test', limit: 2, windowSeconds: 60 }

    await enforceRateLimit(deps, policy, 'caller')
    await enforceRateLimit(deps, policy, 'caller')

    await expect(enforceRateLimit(deps, policy, 'caller')).rejects.toMatchObject({
      message: 'Too Many Requests',
      extensions: { http: { status: 429 }, description: 'Too many attempts. Try again later.' }
    })
  })

  it('counts under the key of the policy and the identity, never the identity in the clear', async () => {
    const { calls, deps } = countingRedis()

    await enforceRateLimit(deps, RATE_LIMITS.setup, 'owner@example.com')

    expect(calls).toHaveLength(1)
    expect(calls[0]).toBe(createKeyspace('qpanel_dev:').rateLimit('setup', 'owner@example.com'))
    expect(calls[0]).not.toContain('owner@example.com')
  })

  it('does not hide a failure of Redis behind a 429', async () => {
    const deps = {
      redis: {
        incr: () => Promise.reject(new Error('CLUSTERDOWN')),
        ttl: () => Promise.resolve(60),
        expire: () => Promise.resolve(1)
      },
      keys: createKeyspace('qpanel_dev:')
    } as unknown as Pick<AppDeps, 'redis' | 'keys'>

    await expect(enforceRateLimit(deps, RATE_LIMITS.setup, 'caller')).rejects.toThrow('CLUSTERDOWN')
  })
})

/** A Redis that keeps one counter and logs every command it is given, with the key it was given it for. */
function storedRedis(recorded: string | null) {
  const commands: string[] = []
  const log = <T,>(command: string, key: string, answer: T): Promise<T> => {
    commands.push(`${command} ${key}`)

    return Promise.resolve(answer)
  }
  const redis = {
    get: (key: string) => log('get', key, recorded),
    incr: (key: string) => log('incr', key, Number(recorded ?? 0) + 1),
    ttl: (key: string) => log('ttl', key, recorded === null ? -2 : 60),
    expire: (key: string) => log('expire', key, 1)
  }

  return { commands, deps: { redis, keys: createKeyspace('qpanel_dev:') } as unknown as Pick<AppDeps, 'redis' | 'keys'> }
}

const FAILURES = { bucket: 'test-failure', limit: 2, windowSeconds: 600 }

describe('enforceBelowLimit', () => {
  it.each([
    ['no counter', null],
    ['a counter under the ceiling', '1']
  ])('lets %s through, and only reads: nothing is counted', async (_label, recorded) => {
    const { commands, deps } = storedRedis(recorded)

    await enforceBelowLimit(deps, FAILURES, 'caller')

    expect(commands).toEqual([`get ${createKeyspace('qpanel_dev:').rateLimit('test-failure', 'caller')}`])
  })

  it.each([
    ['at', '2'],
    ['over', '3']
  ])('refuses with a 429 once the counter is %s the ceiling, and still counts nothing', async (_label, recorded) => {
    const { commands, deps } = storedRedis(recorded)

    await expect(enforceBelowLimit(deps, FAILURES, 'caller')).rejects.toMatchObject({
      message: 'Too Many Requests',
      extensions: { http: { status: 429 }, description: 'Too many attempts. Try again later.' }
    })

    expect(commands).toHaveLength(1)
    expect(commands[0]).toMatch(/^get /u)
  })

  it('reads the counter of the policy and the identity, never the identity in the clear', async () => {
    const { commands, deps } = storedRedis('0')

    await enforceBelowLimit(deps, RATE_LIMITS.loginFailure, 'owner@example.com')

    expect(commands).toEqual([`get ${createKeyspace('qpanel_dev:').rateLimit('login:failure', 'owner@example.com')}`])
    expect(commands[0]).not.toContain('owner@example.com')
  })

  it('does not hide a failure of Redis behind a 429', async () => {
    const deps = {
      redis: { get: () => Promise.reject(new Error('CLUSTERDOWN')) },
      keys: createKeyspace('qpanel_dev:')
    } as unknown as Pick<AppDeps, 'redis' | 'keys'>

    await expect(enforceBelowLimit(deps, FAILURES, 'caller')).rejects.toThrow('CLUSTERDOWN')
  })
})

describe('recordFailure', () => {
  it('counts one hit under the key of the policy and the identity, and arms the window of the first one', async () => {
    const { commands, deps } = storedRedis(null)
    const key = createKeyspace('qpanel_dev:').rateLimit('test-failure', 'caller')

    await recordFailure(deps, FAILURES, 'caller')

    expect(commands).toEqual([`incr ${key}`, `expire ${key}`])
    expect(key).not.toContain('caller')
  })

  it('refuses nothing, however far over the ceiling the counter already is', async () => {
    const { commands, deps } = storedRedis('50')

    await expect(recordFailure(deps, FAILURES, 'caller')).resolves.toBeUndefined()

    expect(commands[0]).toMatch(/^incr /u)
  })

  it('does not hide a failure of Redis', async () => {
    const deps = {
      redis: { incr: () => Promise.reject(new Error('CLUSTERDOWN')) },
      keys: createKeyspace('qpanel_dev:')
    } as unknown as Pick<AppDeps, 'redis' | 'keys'>

    await expect(recordFailure(deps, FAILURES, 'caller')).rejects.toThrow('CLUSTERDOWN')
  })
})

describe('rateLimitIdentity', () => {
  it('is the address of the caller, or one shared name when there is none', () => {
    expect(rateLimitIdentity({ ip: '10.1.2.3', userAgent: null })).toBe('10.1.2.3')
    expect(rateLimitIdentity({ ip: null, userAgent: 'curl' })).toBe(UNKNOWN_CLIENT)
    expect(UNKNOWN_CLIENT).toBe('unknown')
  })
})
