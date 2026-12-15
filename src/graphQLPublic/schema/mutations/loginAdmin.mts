import { throwUnauthorizedError } from '@axiumine/koa-utils/graphQL/throw/throwUnauthorizedError'
import { clearRateLimit, networkIdentity, pairIdentity, RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { GraphQLBoolean, GraphQLNonNull, GraphQLString } from 'graphql'

import { writeAuditEvent } from '../../../lib/audit/writeAuditEvent.mts'
import { authenticate, credentialsStillCurrent } from '../../../lib/auth/authenticate.mts'
import { issueSession } from '../../../lib/auth/issueSession.mts'
import { enforceBelowLimit, enforceRateLimit, recordFailure } from '../../../lib/graphql/rateLimit.mts'
import { resolver } from '../../../lib/graphql/resolver.mts'
import { rateLimitIdentity } from '../../../lib/http/client.mts'
import { LoginPayloadType } from '../types/LoginPayloadType.mts'

/** The one answer to every failed login: it does not say whether the email exists. */
export const INVALID_CREDENTIALS_MESSAGE = 'Invalid email or password.'

interface LoginAdminArgs {
  email: string
  password: string
  rememberMe: boolean | null | undefined
}

/**
 * Logs the admin in. In this order: the rate limits (ADR-049), one bcrypt comparison whatever the email (`authenticate`), the audit
 * event, and only then the session. The limits are read before the password is looked at, so a refused caller costs Redis reads and no
 * bcrypt: every attempt counts per client **network** (`loginIp`: an IPv6 address as its /64), and the **failed** ones count per email
 * and network together (`loginFailure`) and per email from everywhere (`loginGlobal`, a slow ceiling). One LAN host that knows the
 * admin's email can therefore lock out only itself: the admin's own network has a counter of its own, which a success clears.
 * Read, compare, record is not atomic: a burst reads the same count, and `loginIp` is what bounds the work it can cause. A failure is `401` with one message for an unknown email and a wrong password alike, and is
 * audited as `login_failed`: with the address and the user agent of the caller, the email only when it is the admin's, never
 * the password. A request the rate limit refuses writes no audit event: the append-only table would otherwise be the cheapest way
 * to fill the disk.
 *
 * ⚠️ **The row is read again once the session is stored** (`issueSession`'s `confirm`). A password or email change that committed
 * after the comparison, and revoked every session before this one existed, would otherwise leave it alive: the session is ended,
 * the attempt is audited as `login_failed` too, and the answer is the same `401`.
 */
export const loginAdmin = {
  type: new GraphQLNonNull(LoginPayloadType),
  description: 'Logs the admin in: the access token in the payload, the refresh token in a signed httpOnly cookie.',
  args: {
    email: { type: new GraphQLNonNull(GraphQLString) },
    password: { type: new GraphQLNonNull(GraphQLString) },
    rememberMe: {
      type: GraphQLBoolean,
      defaultValue: false,
      description: 'True keeps the session for 30 days instead of 1. The cap runs from this login and is never extended.'
    }
  },
  resolve: resolver(async (args: LoginAdminArgs, { deps, client, cookies }) => {
    const network = networkIdentity(rateLimitIdentity(client))
    const email = args.email.trim().toLowerCase()
    const failures = pairIdentity(email, network)

    await enforceRateLimit(deps, RATE_LIMITS.loginIp, network)
    await enforceBelowLimit(deps, RATE_LIMITS.loginFailure, failures)
    await enforceBelowLimit(deps, RATE_LIMITS.loginGlobal, email)

    const result = await authenticate(deps, args.email, args.password)

    if (result.outcome !== 'authenticated') {
      await recordFailure(deps, RATE_LIMITS.loginFailure, failures)
      await recordFailure(deps, RATE_LIMITS.loginGlobal, email)
      await writeAuditEvent(deps.db, {
        action: 'login_failed',
        entityType: result.outcome === 'wrong_password' ? 'admin' : null,
        entityId: result.outcome === 'wrong_password' ? result.admin.id : null,
        client,
        detail:
          result.outcome === 'wrong_password'
            ? { reason: result.outcome, email: result.admin.email }
            : { reason: result.outcome }
      })

      return throwUnauthorizedError(INVALID_CREDENTIALS_MESSAGE)
    }

    // The failures of this email from this network are forgiven; the slow ceiling per email keeps counting.
    await clearRateLimit(deps.redis, deps.keys, RATE_LIMITS.loginFailure, failures)

    const rememberMe = args.rememberMe === true
    await writeAuditEvent(deps.db, {
      action: 'login_succeeded',
      entityType: 'admin',
      entityId: result.admin.id,
      client,
      detail: { rememberMe }
    })

    return issueSession(deps, cookies, { adminId: result.admin.id, email: result.admin.email, rememberMe }, async () => {
      if (await credentialsStillCurrent(deps.db, result.checked)) return

      await writeAuditEvent(deps.db, {
        action: 'login_failed',
        entityType: 'admin',
        entityId: result.admin.id,
        client,
        detail: { reason: 'credentials_changed', email: result.admin.email }
      })

      throwUnauthorizedError(INVALID_CREDENTIALS_MESSAGE)
    })
  })
}
