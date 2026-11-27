import { throwTooManyRequestsError } from '@axiumine/koa-utils/graphQL/throw/throwTooManyRequestsError'
import { RateLimitError } from '@thedoctorweb_agency/qpanel-common/session/errors'
import { assertUnderRateLimit, type RateLimitPolicy } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'

import type { AppDeps } from '../../deps.mts'

/**
 * Counts one hit of `identity` against `policy` (the limits live in `RATE_LIMITS` of `qpanel-common`) and answers 429 when it
 * is over. Counted before the password is looked at, so a refused caller costs one Redis `INCR` and no bcrypt.
 */
export async function enforceRateLimit(
  deps: Pick<AppDeps, 'redis' | 'keys'>,
  policy: RateLimitPolicy,
  identity: string
): Promise<void> {
  try {
    await assertUnderRateLimit(deps.redis, deps.keys, policy, identity)
  } catch (error) {
    if (error instanceof RateLimitError) throwTooManyRequestsError('Too many attempts. Try again later.')
    throw error
  }
}
