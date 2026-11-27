import { GraphQLObjectType } from 'graphql'

import { setupAdmin } from './mutations/setupAdmin.mts'

export const Mutations = new GraphQLObjectType({
  name: 'Mutation',
  fields: { setupAdmin }
})
