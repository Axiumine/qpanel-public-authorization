import { GraphQLObjectType } from 'graphql'

import { setupStatus } from './queries/setupStatus.mts'

export const Queries = new GraphQLObjectType({
  name: 'Query',
  fields: { setupStatus }
})
