// Property-based tests of what is read off a request: the address (X-Forwarded-For reaches it) and the User-Agent header.
// Left out of the mutation run on purpose (vitest.mutation.config.mts).
import { isIP } from 'node:net'

import fc from 'fast-check'
import { describe, expect, it } from 'vitest'

import { describeClient, normalizeIp, rateLimitIdentity, USER_AGENT_MAX_LENGTH } from '../../src/lib/http/client.mts'

const zone = fc.string({ unit: 'binary', maxLength: 10 })
const anyAddress = fc.oneof(
  fc.ipV4(),
  fc.ipV6(),
  fc.ipV4().map((address) => `::ffff:${address}`),
  fc.tuple(fc.ipV6(), zone).map(([address, id]) => `${address}%${id}`),
  fc.tuple(fc.ipV4(), zone).map(([address, rest]) => `${address}${rest}`),
  fc.string({ unit: 'binary' })
)
const userAgent = fc.oneof(fc.string({ unit: 'binary' }), fc.string({ unit: 'binary', minLength: 400, maxLength: 2000 }))

describe('describeClient, for any address and User-Agent', () => {
  // The address goes into an `inet` column and names a rate-limit bucket.
  it('answers an address or nothing, a bounded User-Agent or nothing, and a bucket', () => {
    fc.assert(
      fc.property(anyAddress, userAgent, (ip, agent) => {
        const client = describeClient(ip, agent)

        if (client.ip !== null) {
          expect(isIP(client.ip)).not.toBe(0)
          expect(client.ip).not.toContain('%')
          expect(client.ip).not.toMatch(/^::ffff:\d+\./i)
        }
        if (client.userAgent === null) {
          expect(agent).toBe('')
        } else {
          expect(client.userAgent.length).toBeLessThanOrEqual(USER_AGENT_MAX_LENGTH)
          expect(agent.startsWith(client.userAgent)).toBe(true)
        }
        expect(rateLimitIdentity(client)).toBe(client.ip ?? 'unknown')
      })
    )
  })
})

describe('normalizeIp, for any address', () => {
  // A caller who could spell one address in several ways would get a fresh rate-limit bucket with each.
  it('ignores a zone id, and the IPv4-mapped spelling of an IPv4 address', () => {
    fc.assert(
      fc.property(fc.ipV4(), fc.ipV6(), zone, fc.constantFrom('::ffff:', '::FFFF:'), (v4, v6, id, mapped) => {
        expect(normalizeIp(`${mapped}${v4}%${id}`)).toBe(v4)
        expect(normalizeIp(`${v4}%${id}`)).toBe(v4)
        expect(normalizeIp(`${v6}%${id}`)).toBe(normalizeIp(v6))
      })
    )
  })

  it('changes nothing when applied to its own answer', () => {
    fc.assert(
      fc.property(anyAddress, (ip) => {
        const once = normalizeIp(ip)

        if (once !== null) expect(normalizeIp(once)).toBe(once)
      })
    )
  })
})
