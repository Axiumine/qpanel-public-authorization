import { createSession, REFRESH_TOKEN_PREFIX } from '@axiumine/qpanel-common/session/lifecycle'
import { MILLISECONDS_PER_DAY, resolveSessionCapDays } from '@axiumine/qpanel-common/session/lifetime'
import { logoutSession } from '@axiumine/qpanel-common/session/revoke'

import type { AppDeps } from '../../deps.mts'
import type { GraphQLContext } from '../../graphQLPublic/context.mts'
import { setRefreshCookie } from './setRefreshCookie.mts'

export interface LoginResult {
  /** The bare token: the SPA sends it as `Authorization: Bearer access:<accessToken>`. */
  readonly accessToken: string
}

/**
 * Opens a session for the admin: the access token goes back in the GraphQL payload and the refresh token into the signed
 * httpOnly `SameSite=Strict` cookie (`refresh_token` and `refresh_token.sig`, signed with the Keygrip keys of `app.keys`).
 * `Secure` is added by nginx. The session lives 1 day, or 30 with `rememberMe`, measured from now and never extended, and the
 * cookie's `maxAge` is the same span.
 *
 * `confirm` runs once the session is stored and before either token leaves the server. When it throws, the session is ended and
 * the error goes on: a revocation of every session that ran before the session was stored cannot have seen it, so this is where
 * a change of the credentials made in that window is caught.
 */
export async function issueSession(
  deps: Pick<AppDeps, 'redis' | 'keys'>,
  cookies: GraphQLContext['cookies'],
  session: { adminId: string; email: string; rememberMe: boolean },
  confirm?: () => Promise<void>
): Promise<LoginResult> {
  const { accessToken, refreshToken } = await createSession(deps.redis, deps.keys, {
    adminId: session.adminId,
    claims: { email: session.email },
    rememberMe: session.rememberMe
  })
  try {
    await confirm?.()
  } catch (error) {
    // The refresh session names its access token and its family: ending it ends both halves.
    await logoutSession(deps.redis, deps.keys, { prefixedRefreshToken: `${REFRESH_TOKEN_PREFIX}${refreshToken}` })
    throw error
  }
  setRefreshCookie({ cookies }, refreshToken, resolveSessionCapDays(session.rememberMe) * MILLISECONDS_PER_DAY)

  return { accessToken }
}
