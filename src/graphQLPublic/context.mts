import type { Context } from 'koa'

import type { AppDeps } from '../deps.mts'
import { type ClientInfo, describeClient } from '../lib/http/client.mts'

/** What every resolver receives: the dependencies, the caller, and the cookie jar the refresh cookie is set on. */
export interface GraphQLContext {
  readonly deps: AppDeps
  readonly client: ClientInfo
  readonly cookies: Context['cookies']
}

export function createContext(ctx: Context, deps: AppDeps): GraphQLContext {
  return { deps, client: describeClient(ctx.ip, ctx.get('user-agent')), cookies: ctx.cookies }
}
