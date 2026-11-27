import { GraphQLNonNull } from 'graphql'

import { adminExists } from '../../../lib/admin/adminExists.mts'
import { resolver } from '../../../lib/graphql/resolver.mts'
import { SetupStatusType } from '../types/SetupStatusType.mts'

export const setupStatus = {
  type: new GraphQLNonNull(SetupStatusType),
  description: 'Whether the admin account exists yet.',
  resolve: resolver(async (_args: Record<string, never>, { deps }) => ({ adminExists: await adminExists(deps.db) }))
}
