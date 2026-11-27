import { GraphQLObjectType } from 'graphql'

import { loginAdmin } from './mutations/loginAdmin.mts'
import { setupAdmin } from './mutations/setupAdmin.mts'

export const Mutations = new GraphQLObjectType({
  name: 'Mutation',
  fields: { setupAdmin, loginAdmin }
})
