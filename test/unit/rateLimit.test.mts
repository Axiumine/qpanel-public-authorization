import { createKeyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { describe, expect, it } from 'vitest'

import type { AppDeps } from '../../src/deps.mts'
import { enforceRateLimit } from '../../src/lib/graphql/rateLimit.mts'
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

describe('rateLimitIdentity', () => {
  it('is the address of the caller, or one shared name when there is none', () => {
    expect(rateLimitIdentity({ ip: '10.1.2.3', userAgent: null })).toBe('10.1.2.3')
    expect(rateLimitIdentity({ ip: null, userAgent: 'curl' })).toBe(UNKNOWN_CLIENT)
    expect(UNKNOWN_CLIENT).toBe('unknown')
  })
})
