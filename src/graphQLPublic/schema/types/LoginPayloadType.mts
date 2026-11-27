import { GraphQLNonNull, GraphQLObjectType, GraphQLString } from 'graphql'

/** What a login or a setup answers. The refresh token is not in it: it travels in a signed httpOnly cookie. */
export const LoginPayloadType = new GraphQLObjectType({
  name: 'LoginPayload',
  fields: {
    accessToken: {
      type: new GraphQLNonNull(GraphQLString),
      description: 'Keep it in memory only and send it as `Authorization: Bearer access:<accessToken>`.'
    }
  }
})
