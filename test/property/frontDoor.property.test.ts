// Property-based tests of the endpoint a stranger reaches: whatever the body, no server error; whatever the arguments, one
// refusal that says nothing. The server is the real one, over a database and a Redis in memory. Left out of the mutation run
// on purpose (vitest.mutation.config.mts).
import { createKeyspace } from '@thedoctorweb_agency/qpanel-common/session/keyspace'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { createPasswordHasher } from '../../src/lib/auth/password.mts'
import { type Answer, makeWorld, PREFIX, ROUNDS, serve, type Service, type World } from './support.ts'

const ADMIN_EMAIL = 'admin@example.com'
const ADMIN_PASSWORD = 'Correct-Horse-Battery-9'

const LOGIN = `mutation ($email: String!, $password: String!, $rememberMe: Boolean) {
  loginAdmin(email: $email, password: $password, rememberMe: $rememberMe) { accessToken }
}`
const SETUP = `mutation ($email: String!, $password: String!, $setupToken: String!) {
  setupAdmin(email: $email, password: $password, setupToken: $setupToken) { accessToken }
}`
const CONFIRM = 'mutation ($token: String!) { confirmEmailChange(token: $token) }'

// Hundreds of requests a property: the unit project's five seconds are not enough on a busy machine.
const HTTP = { timeout: 30_000 }

const text = fc.string({ unit: 'binary', maxLength: 200 })
const email = fc.oneof(text, fc.emailAddress(), fc.constantFrom(ADMIN_EMAIL, ` ${ADMIN_EMAIL.toUpperCase()} `))
// Long random hex in front, so that finding it anywhere can only mean it was copied there, and it is never the admin's.
const password = fc.tuple(fc.stringMatching(/^[0-9a-f]{16}$/), text).map(([mark, rest]) => `${mark}${rest}`)

function post(service: Service, query: string, variables: Record<string, unknown>): Promise<Answer> {
  return service.post(JSON.stringify({ query, variables }))
}

describe('any request body', HTTP, () => {
  let service: Service
  beforeAll(async () => {
    service = await serve(makeWorld().deps)
  })
  afterAll(async () => {
    await service.stop()
  })

  const query = fc.oneof(
    fc.constantFrom(LOGIN, SETUP, CONFIRM, '{ setupStatus { adminExists } }', '{ __schema { types { name } } }'),
    fc
      .array(fc.constantFrom('{', '}', '(', ')', '$', ':', '!', '"', '@', '...', 'query', 'mutation', 'setupStatus', ' '))
      .map((parts) => parts.join('')),
    text
  )
  const graphql = fc.record(
    { query, variables: fc.jsonValue(), operationName: fc.jsonValue(), extensions: fc.jsonValue() },
    { requiredKeys: [] }
  )
  const body = fc.oneof(
    graphql.map((value) => JSON.stringify(value)),
    fc.json(),
    text
  )
  const contentType = fc.constantFrom(
    'application/json',
    'application/json',
    'application/json; charset=utf-16',
    'application/json; charset=nonsense',
    'application/graphql',
    'application/x-www-form-urlencoded',
    'text/plain'
  )

  it('is answered below 500, with no stack trace', async () => {
    await fc.assert(
      fc.asyncProperty(body, contentType, async (sent, type) => {
        const answer = await service.post(sent, type)

        expect(answer.status).toBeLessThan(500)
        expect(answer.text).not.toMatch(/node_modules|\.mts:\d|stacktrace/)
      }),
      { numRuns: 200 }
    )
  })
})

describe('loginAdmin', HTTP, () => {
  let world: World
  let service: Service
  let refusal: Answer
  beforeAll(async () => {
    const passwordHash = await createPasswordHasher(ROUNDS).hash(ADMIN_PASSWORD)
    world = makeWorld({ admin: { id: 1, email: ADMIN_EMAIL, passwordHash } })
    service = await serve(world.deps)
    refusal = await post(service, LOGIN, { email: 'nobody@example.com', password: 'x' })
  })
  afterAll(async () => {
    await service.stop()
  })

  // The admin's address and any other get the same answer, and the audit trail never holds what was typed as a password.
  it('refuses every wrong pair with the same 401, and keeps the password out of the database', async () => {
    expect(refusal.status).toBe(401)

    await fc.assert(
      fc.asyncProperty(email, password, fc.option(fc.boolean()), async (typedEmail, typed, rememberMe) => {
        world.parameters.length = 0

        const answer = await post(service, LOGIN, { email: typedEmail, password: typed, rememberMe })

        expect(answer).toEqual(refusal)
        expect(world.parameters.filter((value) => String(value).includes(typed.slice(0, 16)))).toEqual([])
        expect(world.keys.filter((key) => key.includes(typed.slice(0, 16)))).toEqual([])
      })
    )
  })
})

describe('setupAdmin without the setup token', HTTP, () => {
  let world: World
  let service: Service
  let refusal: Answer
  beforeAll(async () => {
    // A digest no token has: the one issued is not known to anyone who guesses.
    world = makeWorld({ stored: { [createKeyspace(PREFIX).setupToken()]: '0'.repeat(64) } })
    service = await serve(world.deps)
    refusal = await post(service, SETUP, { email: ADMIN_EMAIL, password: ADMIN_PASSWORD, setupToken: 'guess' })
  })
  afterAll(async () => {
    await service.stop()
  })

  // Nothing is said about the email or the password before the token is right.
  it('answers one 403 whatever the token, the email and the password', async () => {
    expect(refusal.status).toBe(403)

    await fc.assert(
      fc.asyncProperty(text, email, password, async (setupToken, typedEmail, typed) => {
        const answer = await post(service, SETUP, { email: typedEmail, password: typed, setupToken })

        expect(answer).toEqual(refusal)
      })
    )
  })
})

describe('confirmEmailChange with a token that names nothing', HTTP, () => {
  let world: World
  let service: Service
  let refusal: Answer
  beforeAll(async () => {
    world = makeWorld()
    service = await serve(world.deps)
    refusal = await post(service, CONFIRM, { token: 'unknown' })
  })
  afterAll(async () => {
    await service.stop()
  })

  it('answers one 400, and the token itself never becomes part of a Redis key', async () => {
    expect(refusal.status).toBe(400)
    const token = fc.tuple(fc.stringMatching(/^[0-9A-Za-z_-]{16}$/), text).map(([mark, rest]) => `${mark}${rest}`)

    await fc.assert(
      fc.asyncProperty(token, async (typed) => {
        world.keys.length = 0

        const answer = await post(service, CONFIRM, { token: typed })

        expect(answer).toEqual(refusal)
        expect(world.keys.filter((key) => key.includes(typed.slice(0, 16)))).toEqual([])
      })
    )
  })
})
