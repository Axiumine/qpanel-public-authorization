import { setLoginCookies } from '@axiumine/koa-utils/lib/setLoginCookies'
import { createSession } from '@thedoctorweb_agency/qpanel-common/session/lifecycle'

import type { AppDeps } from '../../deps.mts'
import type { GraphQLContext } from '../../graphQLPublic/context.mts'

export interface LoginResult {
  /** The bare token: the SPA sends it as `Authorization: Bearer access:<accessToken>`. */
  readonly accessToken: string
}

/**
 * Opens a session for the admin: the access token goes back in the GraphQL payload and the refresh token into the signed
 * httpOnly `SameSite=Strict` cookie (`refresh_token` and `refresh_token.sig`, signed with the Keygrip keys of `app.keys`).
 * `Secure` is added by nginx. The session lives 1 day, or 30 with `rememberMe`, measured from now and never extended.
 */
export async function issueSession(
  deps: Pick<AppDeps, 'redis' | 'keys'>,
  cookies: GraphQLContext['cookies'],
  session: { adminId: string; email: string; rememberMe: boolean }
): Promise<LoginResult> {
  const { accessToken, refreshToken } = await createSession(deps.redis, deps.keys, {
    adminId: session.adminId,
    claims: { email: session.email },
    rememberMe: session.rememberMe
  })
  setLoginCookies({ cookies }, refreshToken)

  return { accessToken }
}
