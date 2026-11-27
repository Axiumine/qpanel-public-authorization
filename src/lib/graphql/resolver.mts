import { throwInternalError } from '@axiumine/koa-utils/graphQL/throw/throwInternalError'
import { GraphQLError } from 'graphql'

import type { GraphQLContext } from '../../graphQLPublic/context.mts'
import { logError } from '../log.mts'

/**
 * The one way a resolver of this service is written. A `GraphQLError` (a `throw*` helper of `@axiumine/koa-utils`: 400, 401,
 * 403, 409, 429) is the answer the resolver chose and passes through with its HTTP status. Anything else is a bug or an outage
 * (a driver error, a Redis timeout): it is logged here and the client gets a plain 500, never the driver's message, which
 * names hosts and constraints.
 */
export function resolver<TArgs, TResult>(run: (args: TArgs, context: GraphQLContext) => Promise<TResult>) {
  return async (_source: unknown, args: TArgs, context: GraphQLContext): Promise<TResult> => {
    try {
      return await run(args, context)
    } catch (error) {
      if (error instanceof GraphQLError) throw error

      logError('GraphQL resolver failed', error)
      return throwInternalError()
    }
  }
}
