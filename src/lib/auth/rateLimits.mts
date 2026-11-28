import type { RateLimitPolicy } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'

/**
 * Limits of this service that `RATE_LIMITS` of qpanel-common does not carry yet.
 *
 * - `emailConfirm`: `confirmEmailChange` attempts per client address per hour. The token is 256 bits, so the limit is not what keeps
 *   a guess from succeeding: it keeps an address from hashing and looking up tokens for ever. The bucket is `email-confirm`, which is
 *   no prefix of `email-change` (qpanel-common's) nor the other way round.
 */
// TODO(common): move to RATE_LIMITS in qpanel-common 0.3.0, next to `emailChange`.
export const LOCAL_RATE_LIMITS = {
  emailConfirm: { bucket: 'email-confirm', limit: 20, windowSeconds: 3600 }
} as const satisfies Record<string, RateLimitPolicy>
