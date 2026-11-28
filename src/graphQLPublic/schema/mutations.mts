import { GraphQLObjectType } from 'graphql'

import { confirmEmailChange } from './mutations/confirmEmailChange.mts'
import { loginAdmin } from './mutations/loginAdmin.mts'
import { setupAdmin } from './mutations/setupAdmin.mts'

export const Mutations = new GraphQLObjectType({
  name: 'Mutation',
  fields: { setupAdmin, loginAdmin, confirmEmailChange }
})
