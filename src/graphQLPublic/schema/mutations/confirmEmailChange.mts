import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import { deleteEmailChangeToken } from '@axiumine/qpanel-common/db/emailChange'
import { ADMIN_ID } from '@axiumine/qpanel-common/db/schema'
import { RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { revokeAllSessions } from '@axiumine/qpanel-common/session/revoke'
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
 * Confirms a pending email change (ADR-009), from the link mailed to the new address. In this order: the rate limit (per
 * address, counted first), then in one transaction the pending change the token names, the row and its `email_changed` audit event
 * (`changeAdminEmail`), every session of the admin revoked, and only then the pending change deleted. A token that names nothing
 * (unknown, used, replaced by a newer request, expired), a new address that is not in the normal form of the `admin` table, and a
 * row that is no longer the one the change was requested for (its password changed since, or its address is neither the old nor
 * the new one) are one `400` with one message. The pending change is a row in PostgreSQL: nothing in Redis can make one.
 *
 * ⚠️ **The pending change is deleted last**, not in the transaction of the change: a failure after the row changed (a Redis
 * timeout while the sessions are revoked) leaves the link valid, so opening it again finishes the job. The change is idempotent:
 * the second run writes neither the row nor a second audit event.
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

    if (!(await changeAdminEmail(deps.db, { token: args.token, client }))) return throwErrorWrongUserInput(INVALID_LINK_MESSAGE)

    await revokeAllSessions(deps.redis, deps.keys, ADMIN_ID)
    await deleteEmailChangeToken(deps.db, args.token)

    return true
  })
}
