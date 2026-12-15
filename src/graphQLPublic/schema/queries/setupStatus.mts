import { networkIdentity, RATE_LIMITS } from '@axiumine/qpanel-common/session/rateLimit'
import { GraphQLNonNull } from 'graphql'

import { adminExists } from '../../../lib/admin/adminExists.mts'
import { enforceRateLimit } from '../../../lib/graphql/rateLimit.mts'
import { resolver } from '../../../lib/graphql/resolver.mts'
import { rateLimitIdentity } from '../../../lib/http/client.mts'
import { SetupStatusType } from '../types/SetupStatusType.mts'

export const setupStatus = {
  type: new GraphQLNonNull(SetupStatusType),
  description:
    'Whether the admin account exists yet. Limited per client network (60 a minute): the login page asks once a load.',
  resolve: resolver(async (_args: Record<string, never>, { deps, client }) => {
    await enforceRateLimit(deps, RATE_LIMITS.setupStatus, networkIdentity(rateLimitIdentity(client)))

    return { adminExists: await adminExists(deps.db) }
  })
}
