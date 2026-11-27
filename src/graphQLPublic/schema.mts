import { GraphQLSchema } from 'graphql'

import { Mutations } from './schema/mutations.mts'
import { Queries } from './schema/queries.mts'

export function buildSchema(): GraphQLSchema {
  return new GraphQLSchema({ query: Queries, mutation: Mutations })
}
