import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { describe, expect, it } from 'vitest'

import { LOCAL_RATE_LIMITS } from '../../src/lib/auth/rateLimits.mts'

describe('LOCAL_RATE_LIMITS', () => {
  it('pins the limits of this service: 20 email confirmations per address per hour', () => {
    expect(LOCAL_RATE_LIMITS).toEqual({ emailConfirm: { bucket: 'email-confirm', limit: 20, windowSeconds: 3600 } })
  })

  it('names no bucket that is a prefix of another bucket, qpanel-common`s included', () => {
    const buckets = [...Object.values(RATE_LIMITS), ...Object.values(LOCAL_RATE_LIMITS)].map((policy) => policy.bucket)

    for (const bucket of buckets) {
      expect(buckets.filter((other) => other !== bucket && other.startsWith(bucket))).toEqual([])
    }
  })
})
