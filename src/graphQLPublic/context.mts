import type { IContextLogin } from '@axiumine/koa-utils/graphQL/schema/context/IContextLogin'
import { type ClientInfo, describeClient } from '@axiumine/qpanel-common/http/client'
import type { Context } from 'koa'

import type { AppDeps } from '../deps.mts'

/**
 * What every resolver receives: the dependencies, the caller, and the cookie jar the refresh cookie is set on. The jar is Koa's own;
 * koa-utils types it narrower (`ICookies`, with `sameSite` as a plain string where Koa wants a literal), hence the cast, once, here.
 */
export interface GraphQLContext {
  readonly deps: AppDeps
  readonly client: ClientInfo
  readonly cookies: IContextLogin['cookies']
}

export function createContext(ctx: Context, deps: AppDeps): GraphQLContext {
  return {
    deps,
    client: describeClient(ctx.ip, ctx.get('user-agent')),
    cookies: ctx.cookies as unknown as IContextLogin['cookies']
  }
}
