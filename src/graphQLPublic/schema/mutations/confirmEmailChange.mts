import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import { normalizeEmail } from '@thedoctorweb_agency/qpanel-common/auth/credentials'
import { ADMIN_ID } from '@thedoctorweb_agency/qpanel-common/db/schema'
import { deleteEmailChangeToken, readEmailChangeToken } from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { revokeAllSessions } from '@thedoctorweb_agency/qpanel-common/session/revoke'
import { GraphQLBoolean, GraphQLNonNull, GraphQLString } from 'graphql'

import { changeAdminEmail } from '../../../lib/admin/changeAdminEmail.mts'
import { enforceRateLimit } from '../../../lib/graphql/rateLimit.mts'
import { resolver } from '../../../lib/graphql/resolver.mts'
import { rateLimitIdentity } from '../../../lib/http/client.mts'

/** The one answer to every token that does not confirm: unknown, used, expired and malformed look the same. */
export const INVALID_LINK_MESSAGE = 'This link is invalid or has expired.'

interface ConfirmEmailChangeArgs {
  token: string
}

/**
 * Confirms a pending email change (ADR-009), from the link mailed to the new address. In this order: the rate limit (per address,
 * counted first), the token's lookup (it is not consumed), the row and its `email_changed` audit event in one transaction, every
 * session of the admin revoked, and only then the token deleted. A token that names nothing, or an address that is not in the
 * normal form of the `admin` table (a login by it would never match), or no admin row at all, is one `400` with one message.
 *
 * ⚠️ **The token goes last**, not before the sessions as a plain reading of the ADR suggests: a failure after the row changed (a
 * Redis timeout while the sessions are revoked) leaves the link valid, so opening it again finishes the job. The change is
 * idempotent; the second run appends a second audit row. Any other pending email-change token stays valid until its own 24 hours
 * are up: they are not indexed, so they cannot be found to be deleted.
 */
export const confirmEmailChange = {
  type: new GraphQLNonNull(GraphQLBoolean),
  description:
    'Confirms a pending email change with the token of the mailed link: the admin address becomes the new one and every session ends. Answers true.',
  args: {
    token: { type: new GraphQLNonNull(GraphQLString), description: 'The token of the link mailed to the new address.' }
  },
  resolve: resolver(async (args: ConfirmEmailChangeArgs, { deps, client }) => {
    await enforceRateLimit(deps, RATE_LIMITS.emailConfirm, rateLimitIdentity(client))

    const pending = await readEmailChangeToken(deps.redis, deps.keys, args.token)
    if (pending === null || normalizeEmail(pending) !== pending) return throwErrorWrongUserInput(INVALID_LINK_MESSAGE)
    if (!(await changeAdminEmail(deps.db, { email: pending, client }))) return throwErrorWrongUserInput(INVALID_LINK_MESSAGE)

    await revokeAllSessions(deps.redis, deps.keys, ADMIN_ID)
    await deleteEmailChangeToken(deps.redis, deps.keys, args.token)

    return true
  })
}
