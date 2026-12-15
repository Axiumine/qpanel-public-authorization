import { printSchema } from 'graphql'
import { describe, expect, it } from 'vitest'

import { buildSchema } from '../../src/graphQLPublic/schema.mts'

// The whole public contract of the service, spelled out: every name, type, nullability, argument and description. A change to the
// API is a change to this text, so it is read in review. (It also pins what no behaviour test would notice, like a description.)
const EXPECTED = [
  'type Query {',
  '  """',
  '  Whether the admin account exists yet. Limited per client network (60 a minute): the login page asks once a load.',
  '  """',
  '  setupStatus: SetupStatus!',
  '}',
  '',
  'type SetupStatus {',
  '  """',
  '  True once the one admin account exists. While it is false, `setupAdmin` creates it.',
  '  """',
  '  adminExists: Boolean!',
  '}',
  '',
  'type Mutation {',
  '  """',
  '  Creates the one admin account and logs it in. Needs the setup token printed in the service log at boot.',
  '  """',
  '  setupAdmin(',
  '    email: String!',
  '',
  '    """At least 12 characters, at most 72 bytes, three of four classes."""',
  '    password: String!',
  '    setupToken: String!',
  '  ): LoginPayload!',
  '',
  '  """',
  '  Logs the admin in: the access token in the payload, the refresh token in a signed httpOnly cookie.',
  '  """',
  '  loginAdmin(',
  '    email: String!',
  '    password: String!',
  '',
  '    """',
  '    True keeps the session for 30 days instead of 1. The cap runs from this login and is never extended.',
  '    """',
  '    rememberMe: Boolean = false',
  '  ): LoginPayload!',
  '',
  '  """',
  '  Confirms a pending email change with the token of the mailed link: the admin address becomes the new one and every session ends. Answers true.',
  '  """',
  '  confirmEmailChange(',
  '    """The token of the link mailed to the new address."""',
  '    token: String!',
  '  ): Boolean!',
  '}',
  '',
  'type LoginPayload {',
  '  """',
  '  Keep it in memory only and send it as `Authorization: Bearer access:<accessToken>`.',
  '  """',
  '  accessToken: String!',
  '}'
].join('\n')

describe('the GraphQL schema', () => {
  it('is exactly the documented contract', () => {
    expect(printSchema(buildSchema())).toBe(EXPECTED)
  })
})
