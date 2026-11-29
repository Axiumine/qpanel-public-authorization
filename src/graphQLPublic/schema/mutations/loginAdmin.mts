import { throwUnauthorizedError } from '@axiumine/koa-utils/graphQL/throw/throwUnauthorizedError'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { GraphQLBoolean, GraphQLNonNull, GraphQLString } from 'graphql'

import { writeAuditEvent } from '../../../lib/audit/writeAuditEvent.mts'
import { authenticate, credentialsStillCurrent } from '../../../lib/auth/authenticate.mts'
import { issueSession } from '../../../lib/auth/issueSession.mts'
import { enforceRateLimit } from '../../../lib/graphql/rateLimit.mts'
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
 * Logs the admin in. In this order: the two rate limits (per address and per email, counted before the password is looked at, so
 * a refused caller costs two Redis increments and no bcrypt), one bcrypt comparison whatever the email (`authenticate`), the audit
 * event, and only then the session. A failure is `401` with one message for an unknown email and a wrong password alike, and is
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
    await enforceRateLimit(deps, RATE_LIMITS.loginIp, rateLimitIdentity(client))
    await enforceRateLimit(deps, RATE_LIMITS.loginEmail, args.email.trim().toLowerCase())

    const result = await authenticate(deps, args.email, args.password)

    if (result.outcome !== 'authenticated') {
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
