import { GraphQLBoolean, GraphQLNonNull, GraphQLObjectType } from 'graphql'

/** Whether the first-run setup is still open. Public: the setup form needs it before anyone has logged in. */
export const SetupStatusType = new GraphQLObjectType({
  name: 'SetupStatus',
  fields: {
    adminExists: {
      type: new GraphQLNonNull(GraphQLBoolean),
      description: 'True once the one admin account exists. While it is false, `setupAdmin` creates it.'
    }
  }
})
