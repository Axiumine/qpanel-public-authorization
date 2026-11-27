import { createServer as createHttpServer, type Server } from 'node:http'

import { ApolloServer } from '@apollo/server'
import { ApolloServerPluginDrainHttpServer } from '@apollo/server/plugin/drainHttpServer'
import { koaMiddleware } from '@as-integrations/koa'
import { createKoaErrorHandler } from '@axiumine/koa-utils/koa/createKoaErrorHandler'
import Keygrip from 'keygrip'
import Koa from 'koa'
import bodyParser from 'koa-bodyparser'

import type { AppDeps } from './deps.mts'
import { createContext, type GraphQLContext } from './graphQLPublic/context.mts'
import { buildSchema } from './graphQLPublic/schema.mts'
import { healthResponse } from './health.mts'
import { errorBody, errorStatus } from './lib/http/errors.mts'
import { logError } from './lib/log.mts'

/** Where the GraphQL endpoint is mounted. nginx maps its public path to this one (Phase 11). */
export const ENDPOINT = '/public-authorization'

/**
 * The algorithm the refresh cookie is signed with. ⚠️ Every service that signs or verifies the cookie must use the same one
 * (the other three read it with `verifySignedRefreshToken` over a `Keygrip` built the same way), or no cookie verifies.
 */
// TODO(common): export it from qpanel-common/session/keygrip, so the four services cannot disagree.
export const KEYGRIP_ALGORITHM = 'sha512'

/** The largest request body: a GraphQL request of this service is a few hundred bytes. */
const BODY_LIMIT = '100kb'

export interface ServerHandles {
  readonly app: Koa
  readonly httpServer: Server
  readonly apollo: ApolloServer<GraphQLContext>
}

/**
 * Builds the Koa app, the Apollo server and the HTTP server, and starts Apollo. It neither listens nor connects to anything:
 * the datastores arrive in `deps`, and `start.mts` listens.
 *
 * GraphQL is POST-only, on top of Apollo's `csrfPrevention` (a POST must carry a content type that forces a preflight) and
 * the refresh cookie's `SameSite=Strict`: there are no CSRF tokens (ADR-006).
 */
export async function createServer(deps: AppDeps): Promise<ServerHandles> {
  const app = new Koa()
  // Behind nginx the socket address is nginx's own. With TRUST_PROXY=1 Koa reads X-Forwarded-For, and `maxIpsCount = 1` keeps
  // only the LAST entry, the one nginx appended: whatever the client put in front of it is ignored.
  app.proxy = deps.trustProxy
  app.maxIpsCount = 1
  app.keys = new Keygrip([...deps.keygripKeys], KEYGRIP_ALGORITHM)
  app.on('error', (error: unknown) => {
    if (errorStatus(error) >= 500) logError('Request failed', error)
  })

  const httpServer = createHttpServer(app.callback())
  const apollo = new ApolloServer<GraphQLContext>({
    schema: buildSchema(),
    plugins: [ApolloServerPluginDrainHttpServer({ httpServer })],
    csrfPrevention: true,
    introspection: !deps.production,
    hideSchemaDetailsFromClientErrors: deps.production,
    includeStacktraceInErrorResponses: false
  })
  await apollo.start()

  const graphql = koaMiddleware(apollo, { context: ({ ctx }) => Promise.resolve(createContext(ctx, deps)) })

  app.use(createKoaErrorHandler({ statusOf: errorStatus, bodyOf: errorBody }))
  app.use(bodyParser({ enableTypes: ['json'], jsonLimit: BODY_LIMIT }))
  app.use(async (ctx, next) => {
    if (ctx.path === ENDPOINT) {
      if (ctx.method !== 'POST') {
        ctx.set('Allow', 'POST')
        ctx.status = 405
        return
      }
      return graphql(ctx, next)
    }
    if (ctx.path === '/health') {
      ctx.body = healthResponse()
    }
  })

  return { app, httpServer, apollo }
}
