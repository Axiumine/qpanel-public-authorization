import { throwTooManyRequestsError } from '@axiumine/koa-utils/graphQL/throw/throwTooManyRequestsError'
import { RateLimitError } from '@axiumine/qpanel-common/session/errors'
import {
  assertBelowRateLimit,
  assertUnderRateLimit,
  type RateLimitPolicy,
  recordRateLimitHit
} from '@axiumine/qpanel-common/session/rateLimit'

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
  await answer429(() => assertUnderRateLimit(deps.redis, deps.keys, policy, identity))
}

/**
 * The first half of a limit that counts **failures** (ADR-049): answers 429 when the counter of `identity` has already reached the
 * policy's ceiling, and counts nothing. The caller does its work and calls `recordFailure` only when the work failed.
 */
export async function enforceBelowLimit(
  deps: Pick<AppDeps, 'redis' | 'keys'>,
  policy: RateLimitPolicy,
  identity: string
): Promise<void> {
  await answer429(() => assertBelowRateLimit(deps.redis, deps.keys, policy, identity))
}

/** The second half: one hit on the counter of `identity`, for a failure. It refuses nothing. */
export async function recordFailure(
  deps: Pick<AppDeps, 'redis' | 'keys'>,
  policy: RateLimitPolicy,
  identity: string
): Promise<void> {
  await recordRateLimitHit(deps.redis, deps.keys, policy, identity)
}

async function answer429(check: () => Promise<void>): Promise<void> {
  try {
    await check()
  } catch (error) {
    if (error instanceof RateLimitError) throwTooManyRequestsError('Too many attempts. Try again later.')
    throw error
  }
}
