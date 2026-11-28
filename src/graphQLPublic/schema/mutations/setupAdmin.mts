import { throwConflictError } from '@axiumine/koa-utils/graphQL/throw/throwConflictError'
import { throwErrorWrongUserInput } from '@axiumine/koa-utils/graphQL/throw/throwErrorWrongUserInput'
import { throwForbiddenError } from '@axiumine/koa-utils/graphQL/throw/throwForbiddenError'
import { checkPassword, normalizeEmail } from '@thedoctorweb_agency/qpanel-common/auth/credentials'
import { checkSetupToken, deleteSetupToken } from '@thedoctorweb_agency/qpanel-common/session/oneShotTokens'
import { RATE_LIMITS } from '@thedoctorweb_agency/qpanel-common/session/rateLimit'
import { GraphQLNonNull, GraphQLString } from 'graphql'

import { adminExists } from '../../../lib/admin/adminExists.mts'
import { createAdmin } from '../../../lib/admin/createAdmin.mts'
import { issueSession } from '../../../lib/auth/issueSession.mts'
import { enforceRateLimit } from '../../../lib/graphql/rateLimit.mts'
import { resolver } from '../../../lib/graphql/resolver.mts'
import { rateLimitIdentity } from '../../../lib/http/client.mts'
import { LoginPayloadType } from '../types/LoginPayloadType.mts'

export const ADMIN_EXISTS_MESSAGE = 'The admin account already exists.'
export const INVALID_EMAIL_MESSAGE = 'Enter a valid email address.'

interface SetupAdminArgs {
  email: string
  password: string
  setupToken: string
}

/**
 * First-run setup (ADR-008). Only while the `admin` table is empty, and only with the one-time token the service printed at boot.
 * In this order, cheapest and least revealing first: the rate limit (per address), the admin already there (409), the token
 * (403, and nothing else is said about the input before it is right), the email and the password policy (400), then the hash,
 * the insert with its audit event in one transaction, the token deleted, and the admin logged in.
 */
export const setupAdmin = {
  type: new GraphQLNonNull(LoginPayloadType),
  description: 'Creates the one admin account and logs it in. Needs the setup token printed in the service log at boot.',
  args: {
    email: { type: new GraphQLNonNull(GraphQLString) },
    password: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'At least 12 characters, at most 72 bytes, three of four classes.'
    },
    setupToken: { type: new GraphQLNonNull(GraphQLString) }
  },
  resolve: resolver(async (args: SetupAdminArgs, { deps, client, cookies }) => {
    await enforceRateLimit(deps, RATE_LIMITS.setup, rateLimitIdentity(client))

    if (await adminExists(deps.db)) return throwConflictError(ADMIN_EXISTS_MESSAGE)
    if (!(await checkSetupToken(deps.redis, deps.keys, args.setupToken))) return throwForbiddenError()

    const email = normalizeEmail(args.email)
    if (email === null) return throwErrorWrongUserInput(INVALID_EMAIL_MESSAGE)
    const problem = checkPassword(args.password, email)
    if (problem !== null) return throwErrorWrongUserInput(problem)

    const adminId = await createAdmin(deps.db, { email, passwordHash: await deps.passwords.hash(args.password), client })
    if (adminId === null) return throwConflictError(ADMIN_EXISTS_MESSAGE)

    await deleteSetupToken(deps.redis, deps.keys)

    return issueSession(deps, cookies, { adminId, email, rememberMe: false })
  })
}
