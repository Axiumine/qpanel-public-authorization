import { GraphQLSchema } from 'graphql'

import { Queries } from './schema/queries.mts'

export function buildSchema(): GraphQLSchema {
  return new GraphQLSchema({ query: Queries })
}
